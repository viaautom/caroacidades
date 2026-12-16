import { useEffect, useState } from 'react'
import L from 'leaflet'
import api from '../../lib/api'
import { isMapActive, useMapStore } from '../../store/map.store'

export function OrtofotoLayer() {
  const { map, activeOrtofotoId, setActiveOrtofoto } = useMapStore()
  const [erro, setErro] = useState('')
  const [carregada, setCarregada] = useState(false)

  useEffect(() => {
    if (!activeOrtofotoId || !isMapActive(map)) return
    let cancelled = false
    let rasterLayer: L.Layer | null = null

    async function carregar() {
      try {
        setErro('')
        setCarregada(false)
        const { data } = await api.get<{ url: string }>(`/ortofotos/${activeOrtofotoId}/url`)
        if (cancelled || !isMapActive(map)) return
        const [{ default: parseGeoraster }, { default: GeoRasterLayer }] = await Promise.all([
          import('georaster'),
          import('georaster-layer-for-leaflet'),
        ])
        if (cancelled || !isMapActive(map)) return
        const georaster = await parseGeoraster(data.url)
        if (cancelled || !isMapActive(map)) return

        const layer = new GeoRasterLayer({
          georaster,
          opacity: 0.85,
          resolution: 256,
          keepBuffer: 2,
        })
        layer.addTo(map)
        rasterLayer = layer
        setCarregada(true)
        map.fitBounds(layer.getBounds(), { padding: [24, 24] })
      } catch (error) {
        if (cancelled) return
        setErro(error instanceof Error ? error.message : 'Falha ao carregar o GeoTIFF.')
      }
    }

    void carregar()
    return () => {
      cancelled = true
      if (rasterLayer && map.hasLayer(rasterLayer)) map.removeLayer(rasterLayer)
    }
  }, [map, activeOrtofotoId])

  if (!activeOrtofotoId) return null

  return (
    <div style={{
      position: 'absolute', top: 12, right: 12, zIndex: 1000,
      display: 'flex', alignItems: 'center', gap: 8, maxWidth: 'min(420px, calc(100% - 24px))',
      padding: '8px 12px', borderRadius: 8, background: 'white',
      boxShadow: '0 2px 10px rgba(15, 23, 42, .2)', color: '#1e3a5f', fontSize: 12,
    }}>
      <span>{erro ? `Erro ao carregar ortofoto: ${erro}` : carregada ? 'Ortofoto ativa' : 'Carregando ortofoto...'}</span>
      <button
        type="button"
        onClick={() => setActiveOrtofoto(null)}
        aria-label="Ocultar ortofoto"
        style={{ border: 0, background: 'transparent', color: '#475569', cursor: 'pointer', fontSize: 17 }}
      >
        ×
      </button>
    </div>
  )
}
