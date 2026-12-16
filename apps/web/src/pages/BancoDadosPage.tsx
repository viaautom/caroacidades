import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Upload } from 'tus-js-client'
import api from '../lib/api'
import { useMapStore } from '../store/map.store'
import { useAuthStore } from '../store/auth.store'
import { supabase } from '../lib/supabase'
import toast from 'react-hot-toast'

type ParcelaListItem = {
  id: string
  codigo: string
  bairro: string | null
  logradouro: string | null
  quadra_codigo: string | null
  area_m2: number | null
}

type OrtofotoItem = {
  id: string
  nome: string
  status: 'uploaded' | 'processing' | 'ready' | 'failed'
  bounds: { west: number; south: number; east: number; north: number } | null
  tamanho_bytes: number
  error: string | null
  created_at: string
}

const MAX_ORTOFOTO_BYTES = 1024 * 1024 * 1024

function uploadGeoTiff(file: File, id: string, userId: string, accessToken: string, onProgress: (progress: number) => void) {
  const endpoint = `${import.meta.env.VITE_SUPABASE_URL}/storage/v1/upload/resumable`
  const sourcePath = `ortofotos/source/${userId}/${id}.tif`

  return new Promise<void>((resolve, reject) => {
    const upload = new Upload(file, {
      endpoint,
      retryDelays: [0, 3000, 5000, 10_000, 20_000],
      chunkSize: 6 * 1024 * 1024,
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      headers: {
        authorization: `Bearer ${accessToken}`,
        apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
        'x-upsert': 'true',
      },
      metadata: {
        bucketName: import.meta.env.VITE_SUPABASE_STORAGE_BUCKET ?? 'sigweb',
        objectName: sourcePath,
        contentType: 'image/tiff',
        cacheControl: '3600',
      },
      onProgress: (sent, total) => onProgress(Math.round((sent / total) * 100)),
      onError: reject,
      onSuccess: () => resolve(),
    })

    upload.findPreviousUploads().then((previous) => {
      const resumable = previous.find((item) =>
        item.metadata.objectName === sourcePath &&
        item.metadata.bucketName === (import.meta.env.VITE_SUPABASE_STORAGE_BUCKET ?? 'sigweb')
      )
      if (resumable) upload.resumeFromPreviousUpload(resumable)
      upload.start()
    }).catch(reject)
  })
}

const inputSt: React.CSSProperties = {
  padding: '10px 14px', border: '1px solid #d1d5db', borderRadius: 8,
  fontSize: 14, width: '100%', maxWidth: 360, boxSizing: 'border-box',
}

const pillSt: React.CSSProperties = {
  padding: '8px 14px', borderRadius: 999, border: '1px solid #d1d5db',
  background: 'white', color: '#374151', cursor: 'pointer', fontSize: 13,
}

function centroidFromGeoJSON(geometry: any): [number, number] | null {
  const ring =
    geometry?.type === 'Polygon' ? geometry.coordinates[0] :
    geometry?.type === 'MultiPolygon' ? geometry.coordinates[0]?.[0] : null
  if (!ring?.length) return null
  const lng = ring.reduce((s: number, c: number[]) => s + c[0], 0) / ring.length
  const lat = ring.reduce((s: number, c: number[]) => s + c[1], 0) / ring.length
  return [lat, lng]
}

export function BancoDadosPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { selectParcela, setPendingTarget, setActiveOrtofoto } = useMapStore()
  const user = useAuthStore(state => state.user)
  const perfil = useAuthStore(state => state.perfil)
  const [search, setSearch] = useState('')
  const [bairroFiltro, setBairroFiltro] = useState('')
  const [logradouroFiltro, setLogradouroFiltro] = useState('')
  const [loadingMapId, setLoadingMapId] = useState<string | null>(null)
  const [arquivoOrtofoto, setArquivoOrtofoto] = useState<File | null>(null)
  const [nomeOrtofoto, setNomeOrtofoto] = useState('')
  const [enviandoOrtofoto, setEnviandoOrtofoto] = useState(false)
  const [progressoOrtofoto, setProgressoOrtofoto] = useState(0)
  const [acaoOrtofotoId, setAcaoOrtofotoId] = useState<string | null>(null)
  const ortofotoInputRef = useRef<HTMLInputElement>(null)
  const podeGerenciarOrtofotos = perfil === 'ADMIN' || perfil === 'FISCAL_TRIBUTARIO' || perfil === 'DESENVOLVEDOR'

  const {
    data: ortofotos = [],
    isLoading: carregandoOrtofotos,
    isError: erroOrtofotos,
  } = useQuery<OrtofotoItem[]>({
    queryKey: ['ortofotos'],
    queryFn: () => api.get('/ortofotos').then((r) => r.data),
    refetchInterval: (query) =>
      query.state.data?.some((item) => item.status === 'uploaded' || item.status === 'processing') ? 3000 : false,
  })

  useEffect(() => {
    if (erroOrtofotos) toast.error('Erro ao carregar ortofotos')
  }, [erroOrtofotos])

  async function handleEnviarOrtofoto() {
    if (!arquivoOrtofoto || !user) return
    if (arquivoOrtofoto.size > MAX_ORTOFOTO_BYTES) {
      toast.error('O limite por arquivo é 1 GB.')
      return
    }
    if (!/\.tiff?$/i.test(arquivoOrtofoto.name)) {
      toast.error('Selecione um arquivo GeoTIFF (.tif ou .tiff).')
      return
    }

    const id = crypto.randomUUID()
    const resumeKey = `ortofoto-upload:${arquivoOrtofoto.name}:${arquivoOrtofoto.size}:${arquivoOrtofoto.lastModified}`
    const previousId = localStorage.getItem(resumeKey)
    const uploadId = previousId ?? id
    localStorage.setItem(resumeKey, uploadId)
    setEnviandoOrtofoto(true)
    setProgressoOrtofoto(0)

    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) throw new Error('Sua sessão expirou. Entre novamente para enviar o arquivo.')
      await uploadGeoTiff(arquivoOrtofoto, uploadId, user.id, session.access_token, setProgressoOrtofoto)
      await api.post('/ortofotos', {
        id: uploadId,
        nome: nomeOrtofoto.trim() || arquivoOrtofoto.name.replace(/\.tiff?$/i, ''),
        tamanhoBytes: arquivoOrtofoto.size,
      })
      localStorage.removeItem(resumeKey)
      toast.success('Upload concluído. A conversão para COG seguirá em segundo plano.')
      setArquivoOrtofoto(null)
      setNomeOrtofoto('')
      if (ortofotoInputRef.current) ortofotoInputRef.current.value = ''
      await qc.invalidateQueries({ queryKey: ['ortofotos'] })
    } catch (error) {
      const message = (error as { response?: { data?: { error?: string } } })?.response?.data?.error
      toast.error(message ?? 'Falha no envio. O upload retomável pode continuar ao selecionar o mesmo arquivo novamente.')
      await qc.invalidateQueries({ queryKey: ['ortofotos'] })
    } finally {
      setEnviandoOrtofoto(false)
    }
  }

  async function reprocessarOrtofoto(id: string) {
    setAcaoOrtofotoId(id)
    try {
      await api.post(`/ortofotos/${id}/reprocessar`)
      toast.success('Conversão reiniciada.')
      await qc.invalidateQueries({ queryKey: ['ortofotos'] })
    } catch (error) {
      const message = (error as { response?: { data?: { error?: string } } })?.response?.data?.error
      toast.error(message ?? 'Não foi possível reiniciar a conversão.')
    } finally {
      setAcaoOrtofotoId(null)
    }
  }

  async function excluirOrtofoto(item: OrtofotoItem) {
    if (!window.confirm(`Excluir o ortofoto "${item.nome}"?`)) return
    setAcaoOrtofotoId(item.id)
    try {
      await api.delete(`/ortofotos/${item.id}`)
      if (useMapStore.getState().activeOrtofotoId === item.id) setActiveOrtofoto(null)
      toast.success('Ortofoto excluído.')
      await qc.invalidateQueries({ queryKey: ['ortofotos'] })
    } catch (error) {
      const message = (error as { response?: { data?: { error?: string } } })?.response?.data?.error
      toast.error(message ?? 'Não foi possível excluir o ortofoto.')
    } finally {
      setAcaoOrtofotoId(null)
    }
  }

  async function handleVerNoMapa(parcelaId: string) {
    setLoadingMapId(parcelaId)
    try {
      const { data } = await api.get(`/parcelas/${parcelaId}`)
      const coords = centroidFromGeoJSON(data.geometry)
      selectParcela(parcelaId)
      if (coords) setPendingTarget({ lat: coords[0], lng: coords[1], zoom: 18 })
      navigate('/mapa')
    } catch {
      toast.error('Erro ao localizar parcela no mapa')
    } finally {
      setLoadingMapId(null)
    }
  }

  const { data = [], isLoading, isError } = useQuery<ParcelaListItem[]>({
    queryKey: ['parcelas-all'],
    queryFn: () => api.get('/parcelas/all').then((r) => r.data),
  })

  const bairros = useMemo(
    () => Array.from(new Set(data.map((p) => p.bairro ?? '').filter(Boolean))).sort(),
    [data]
  )

  const logradouros = useMemo(
    () => Array.from(new Set(data.map((p) => p.logradouro ?? '').filter(Boolean))).sort(),
    [data]
  )

  const filteredData = useMemo(() => {
    const term = search.trim().toLowerCase()
    return data.filter((item) => {
      if (bairroFiltro && item.bairro !== bairroFiltro) return false
      if (logradouroFiltro && item.logradouro !== logradouroFiltro) return false
      if (!term) return true
      return [item.codigo, item.bairro, item.logradouro, item.quadra_codigo, item.id]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term))
    })
  }, [data, search, bairroFiltro, logradouroFiltro])

  useEffect(() => {
    if (isError) toast.error('Erro ao carregar parcelas do banco de dados')
  }, [isError])

  return (
    <div style={{ padding: 24, minHeight: '100vh', background: '#f8fafc' }}>
      <div style={{ marginBottom: 24, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h1 style={{ margin: 0, fontSize: 26, color: '#1e3a5f' }}>Banco de Dados</h1>
        <p style={{ margin: 0, color: '#64748b', maxWidth: 760, lineHeight: 1.6 }}>
          Lista de todas as parcelas cadastradas no banco de dados. Use os filtros para encontrar lotes por código, bairro, logradouro ou ID.
          Clique em uma linha para abrir o detalhamento da parcela.
        </p>
      </div>

      <section style={{ marginBottom: 24, padding: 18, background: 'white', border: '1px solid #e2e8f0', borderRadius: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, color: '#1e3a5f' }}>Ortomosaicos e imageamento</h2>
            <p style={{ margin: '6px 0 0', fontSize: 13, color: '#64748b' }}>
              Envie GeoTIFFs georreferenciados. O servidor os converte para COG antes de exibir no mapa.
            </p>
          </div>
          {podeGerenciarOrtofotos && (
            <button type="button" onClick={() => ortofotoInputRef.current?.click()} disabled={enviandoOrtofoto}
              style={{ padding: '9px 14px', border: 0, borderRadius: 7, background: '#2563eb', color: 'white', cursor: 'pointer', fontWeight: 600 }}>
              Selecionar GeoTIFF
            </button>
          )}
        </div>

        {podeGerenciarOrtofotos && (
          <>
            <input ref={ortofotoInputRef} type="file" accept=".tif,.tiff,image/tiff" hidden
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null
                setArquivoOrtofoto(file)
                setNomeOrtofoto(file?.name.replace(/\.tiff?$/i, '') ?? '')
              }} />
            {arquivoOrtofoto && (
              <div style={{ display: 'flex', gap: 10, alignItems: 'end', flexWrap: 'wrap', marginTop: 14 }}>
                <div style={{ flex: '1 1 240px' }}>
                  <label style={{ display: 'block', marginBottom: 5, fontSize: 12, color: '#475569' }}>Nome no mapa</label>
                  <input value={nomeOrtofoto} onChange={(event) => setNomeOrtofoto(event.target.value)}
                    style={{ ...inputSt, maxWidth: 'none' }} maxLength={200} />
                </div>
                <span style={{ fontSize: 12, color: '#64748b' }}>
                  {arquivoOrtofoto.name} · {(arquivoOrtofoto.size / (1024 * 1024)).toFixed(1)} MB
                </span>
                <button type="button" onClick={handleEnviarOrtofoto} disabled={enviandoOrtofoto}
                  style={{ ...pillSt, borderColor: '#93c5fd', color: '#1d4ed8', opacity: enviandoOrtofoto ? 0.6 : 1 }}>
                  {enviandoOrtofoto ? `Enviando ${progressoOrtofoto}%` : 'Enviar e converter'}
                </button>
              </div>
            )}
            {enviandoOrtofoto && (
              <progress value={progressoOrtofoto} max={100} style={{ width: '100%', marginTop: 10 }} />
            )}
            <p style={{ margin: '10px 0 0', fontSize: 12, color: '#64748b' }}>
              Limite: 1 GB por arquivo. Configure o bucket privado do Supabase para pelo menos 2 GB e reserve 3 GB livres no volume temporário do servidor.
            </p>
          </>
        )}

        <div style={{ display: 'grid', gap: 8, marginTop: 16 }}>
          {carregandoOrtofotos && <span style={{ color: '#64748b', fontSize: 13 }}>Carregando ortofotos...</span>}
          {!carregandoOrtofotos && ortofotos.length === 0 && (
            <span style={{ color: '#94a3b8', fontSize: 13 }}>Nenhum ortofoto enviado.</span>
          )}
          {ortofotos.map((item) => (
            <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px', border: '1px solid #e2e8f0', borderRadius: 8 }}>
              <strong style={{ flex: '1 1 180px', color: '#1e3a5f', fontSize: 13 }}>{item.nome}</strong>
              <span style={{ color: item.status === 'ready' ? '#15803d' : item.status === 'failed' ? '#b91c1c' : '#a16207', fontSize: 12 }}>
                {item.status === 'ready' ? 'Pronto' : item.status === 'failed' ? 'Falha na conversão' : 'Convertendo...'}
              </span>
              <span style={{ color: '#64748b', fontSize: 12 }}>{(Number(item.tamanho_bytes) / (1024 * 1024)).toFixed(1)} MB</span>
              {item.status === 'ready' && (
                <button type="button" onClick={() => {
                  setActiveOrtofoto(item.id)
                  navigate('/mapa')
                }} style={{ ...pillSt, padding: '5px 10px', color: '#1d4ed8' }}>
                  Ver no mapa
                </button>
              )}
              {podeGerenciarOrtofotos && item.status === 'failed' && (
                <button type="button" disabled={acaoOrtofotoId === item.id} onClick={() => reprocessarOrtofoto(item.id)}
                  style={{ ...pillSt, padding: '5px 10px' }}>Tentar novamente</button>
              )}
              {podeGerenciarOrtofotos && item.status !== 'processing' && (
                <button type="button" disabled={acaoOrtofotoId === item.id} onClick={() => excluirOrtofoto(item)}
                  style={{ ...pillSt, padding: '5px 10px', color: '#b91c1c' }}>Excluir</button>
              )}
              {item.error && <small style={{ flexBasis: '100%', color: '#b91c1c' }}>{item.error}</small>}
            </div>
          ))}
        </div>
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12, marginBottom: 22, alignItems: 'end' }}>
        <div style={{ minWidth: 0 }}>
          <label style={{ display: 'block', marginBottom: 6, fontSize: 13, color: '#475569' }}>Buscar</label>
          <input
            placeholder="código, bairro, logradouro ou id"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={inputSt}
          />
        </div>
        <div style={{ minWidth: 0 }}>
          <label style={{ display: 'block', marginBottom: 6, fontSize: 13, color: '#475569' }}>Bairro</label>
          <select
            value={bairroFiltro}
            onChange={(e) => setBairroFiltro(e.target.value)}
            style={inputSt}
          >
            <option value="">Todos os bairros</option>
            {bairros.map((bairro) => (
              <option key={bairro} value={bairro}>{bairro}</option>
            ))}
          </select>
        </div>
        <div style={{ minWidth: 0 }}>
          <label style={{ display: 'block', marginBottom: 6, fontSize: 13, color: '#475569' }}>Logradouro</label>
          <select
            value={logradouroFiltro}
            onChange={(e) => setLogradouroFiltro(e.target.value)}
            style={inputSt}
          >
            <option value="">Todos os logradouros</option>
            {logradouros.map((logradouro) => (
              <option key={logradouro} value={logradouro}>{logradouro}</option>
            ))}
          </select>
        </div>
      </div>

      <div style={{ marginBottom: 16, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <span style={{ ...pillSt, background: '#eff6ff', borderColor: '#bfdbfe', color: '#1d4ed8' }}>
          Total no banco: {data.length}
        </span>
        <span style={{ ...pillSt, background: '#f8fafc', borderColor: '#cbd5e1' }}>
          Exibindo: {filteredData.length}
        </span>
      </div>

      <div style={{ background: 'white', border: '1px solid #e2e8f0', borderRadius: 14, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead style={{ background: '#f8fafc' }}>
            <tr>
              <th style={{ textAlign: 'left', padding: '14px 16px', color: '#475569' }}>Código</th>
              <th style={{ textAlign: 'left', padding: '14px 16px', color: '#475569' }}>Bairro</th>
              <th style={{ textAlign: 'left', padding: '14px 16px', color: '#475569' }}>Logradouro</th>
              <th style={{ textAlign: 'left', padding: '14px 16px', color: '#475569' }}>Quadra</th>
              <th style={{ textAlign: 'right', padding: '14px 16px', color: '#475569' }}>Área (m²)</th>
              <th style={{ padding: '14px 16px', color: '#475569' }}>Mapa</th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr><td colSpan={6} style={{ padding: 20, textAlign: 'center', color: '#64748b' }}>Carregando parcelas...</td></tr>
            ) : filteredData.length === 0 ? (
              <tr><td colSpan={6} style={{ padding: 20, textAlign: 'center', color: '#64748b' }}>Nenhuma parcela encontrada.</td></tr>
            ) : filteredData.map((parcela) => (
              <tr
                key={parcela.id}
                onClick={() => navigate(`/cadastro/parcelas/${parcela.id}`)}
                style={{ cursor: 'pointer', transition: 'background 0.15s', borderTop: '1px solid #f1f5f9' }}
                onMouseEnter={(e) => { (e.currentTarget as HTMLTableRowElement).style.background = '#f8fafc' }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLTableRowElement).style.background = 'transparent' }}
              >
                <td style={{ padding: '14px 16px', fontWeight: 600, color: '#1f2937' }}>{parcela.codigo}</td>
                <td style={{ padding: '14px 16px', color: '#475569' }}>{parcela.bairro ?? '—'}</td>
                <td style={{ padding: '14px 16px', color: '#475569' }}>{parcela.logradouro ?? '—'}</td>
                <td style={{ padding: '14px 16px', color: '#475569' }}>{parcela.quadra_codigo ?? '—'}</td>
                <td style={{ padding: '14px 16px', textAlign: 'right', color: '#475569' }}>{parcela.area_m2 ? parcela.area_m2.toFixed(2) : '—'}</td>
                <td style={{ padding: '10px 16px' }}>
                  <button
                    onClick={(e) => { e.stopPropagation(); handleVerNoMapa(parcela.id) }}
                    disabled={loadingMapId === parcela.id}
                    style={{
                      padding: '4px 10px', background: '#eff6ff', color: '#2563eb',
                      border: '1px solid #bfdbfe', borderRadius: 5, cursor: 'pointer',
                      fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap',
                      opacity: loadingMapId === parcela.id ? 0.6 : 1,
                    }}
                  >
                    {loadingMapId === parcela.id ? '...' : '📍 Ver'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
