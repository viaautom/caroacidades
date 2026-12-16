import { useEffect, useRef } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { isMapActive, useMapStore, BaseLayerId } from '../../store/map.store'
import { MVTLayer } from './MVTLayer'
import { EditToolbar } from './EditToolbar'
import { LayerControl } from './LayerControl'
import { CamadasPanel } from './CamadasPanel'
import { BairrosLayer } from './BairrosLayer'
import { StreetView360 } from './StreetView360'
import { CamadasVetoriaisLayer } from './CamadasVetoriaisLayer'
import { PgvLayer } from './PgvLayer'
import { PatrimonioLayer } from './PatrimonioLayer'
import { BaseLayerSwitcher } from './BaseLayerSwitcher'
import { BufferToolbar } from './BufferToolbar'
import { PrintControl } from './PrintControl'
import { MouseCoordinates } from './MouseCoordinates'
import { OrtofotoLayer } from './OrtofotoLayer'

// Tile configs. Google Satélite bloqueia por Referer em produção —
// usa ESRI World Imagery que é público e não requer API key.
const TILE_CONFIGS: Record<BaseLayerId, { url: string; attribution: string; subdomains?: string[] }> = {
  osm: {
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    subdomains: ['a', 'b', 'c'],
  },
  google_maps: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles © Esri, HERE, Garmin, USGS, Intermap, INCREMENT P, NRCan, Esri Japan, METI, Esri China (Hong Kong), Esri Korea, Esri (Thailand), NGCC, © OpenStreetMap contributors, and the GIS User Community',
  },
  google_satellite: {
    url: 'https://mt{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}',
    attribution: '© Google',
    subdomains: ['0', '1', '2', '3'],
  },
  topografia: {
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    attribution: '© <a href="https://opentopomap.org/">OpenTopoMap</a>',
    subdomains: ['a', 'b', 'c'],
  },
}

export function SIGMap({ compact = false }: { compact?: boolean } = {}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const baseTileRef  = useRef<L.TileLayer | null>(null)
  const { setMap, map, baseLayer, pendingTarget, setPendingTarget, flyTo, initialViewLoaded } = useMapStore()

  // Inicializa o mapa uma única vez — espera a visão inicial (vinda do banco,
  // ver MainLayout.tsx) carregar, pra já nascer no lugar certo em vez de
  // mostrar a visão padrão e pular pra referência depois.
  useEffect(() => {
    if (!containerRef.current || map || !initialViewLoaded) return
    const instance = L.map(containerRef.current, {
      center: useMapStore.getState().initialCenter, zoom: useMapStore.getState().initialZoom,
      zoomControl: true, attributionControl: true,
    })
    setMap(instance)
    return () => {
      instance.remove()
      setMap(null)  // libera o store para o próximo SIGMap inicializar
    }
  }, [initialViewLoaded]) // eslint-disable-line react-hooks/exhaustive-deps

  // Executa flyTo pendente assim que o mapa estiver disponível
  useEffect(() => {
    if (!isMapActive(map) || !pendingTarget) return
    flyTo(pendingTarget.lat, pendingTarget.lng, pendingTarget.zoom)
    setPendingTarget(null)
  }, [map, pendingTarget]) // eslint-disable-line react-hooks/exhaustive-deps

  // Troca o tile base sempre que baseLayer mudar
  useEffect(() => {
    if (!isMapActive(map)) return
    if (baseTileRef.current) {
      map.removeLayer(baseTileRef.current)
      baseTileRef.current = null
    }
    const cfg = TILE_CONFIGS[baseLayer]
    baseTileRef.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: 22,
      ...(cfg.subdomains ? { subdomains: cfg.subdomains } : {}),
    })
    baseTileRef.current.addTo(map)
  }, [map, baseLayer])

  // Ortomosaico (opcional, via env)
  useEffect(() => {
    if (!isMapActive(map)) return
    const url = import.meta.env.VITE_ORTOMOSAICO_WMTS_URL
    if (!url) return
    const layer = L.tileLayer(url, { attribution: 'Ortomosaico SIGWEB 2026', maxZoom: 22, opacity: 0.85 })
    layer.addTo(map)
    return () => { map.removeLayer(layer) }
  }, [map])

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
      {map && (
        <>
          {!compact && <BaseLayerSwitcher />}
          <MVTLayer />
          {!compact && <OrtofotoLayer />}
          <BairrosLayer />
          <CamadasVetoriaisLayer />
          <PgvLayer />
          <PatrimonioLayer />
          {!compact && <StreetView360 />}
          {!compact && <EditToolbar />}
          {!compact && <BufferToolbar />}
          {!compact && <LayerControl />}
          {!compact && <CamadasPanel />}
          {!compact && <PrintControl />}
          {!compact && <MouseCoordinates />}
        </>
      )}
    </div>
  )
}
