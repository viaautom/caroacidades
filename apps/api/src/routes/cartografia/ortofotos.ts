import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { query, queryOne } from '../../db/pool'
import { authMiddleware } from '../../middleware/auth.middleware'
import { requireRole } from '../../middleware/rbac.middleware'
import { getSignedUrl, supabaseAdmin } from '../../services/supabase.service'

const MAX_FILE_SIZE = 1024 * 1024 * 1024
const idSchema = z.string().uuid()

const iniciarSchema = z.object({
  id: idSchema,
  nome: z.string().trim().min(1).max(200),
  tamanhoBytes: z.number().int().positive().max(MAX_FILE_SIZE),
})

type Ortofoto = {
  id: string
  storage_path: string
  source_path: string | null
  status: 'uploaded' | 'processing' | 'ready' | 'failed'
}

export const MIGRATION_ORTOFOTOS = `
  CREATE TABLE IF NOT EXISTS sigweb.ortofotos (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nome TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    source_path TEXT,
    status TEXT NOT NULL DEFAULT 'uploaded'
      CHECK (status IN ('uploaded', 'processing', 'ready', 'failed')),
    bounds JSONB,
    tamanho_bytes BIGINT NOT NULL,
    error TEXT,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_ortofotos_status_created
    ON sigweb.ortofotos (status, created_at DESC);
`

async function enfileirarConversao(row: Ortofoto) {
  if (!row.source_path) throw new Error('O GeoTIFF original não está disponível para conversão.')
  const workerUrl = process.env.RASTER_WORKER_URL ?? 'http://raster-worker:8000'
  const workerToken = process.env.RASTER_WORKER_TOKEN
  if (!workerToken) throw new Error('RASTER_WORKER_TOKEN não está configurado na API.')

  const sourceUrl = await getSignedUrl(row.source_path, 24 * 60 * 60)
  const response = await fetch(`${workerUrl}/jobs`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${workerToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ id: row.id, source_url: sourceUrl, source_path: row.source_path }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) {
    const detail = await response.text()
    throw new Error(`O processador raster recusou o arquivo (${response.status}): ${detail.slice(0, 300)}`)
  }
}

export async function ortofotosRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware)

  app.get('/ortofotos', async () => query(`
    SELECT id, nome, status, bounds, tamanho_bytes, error, created_at
    FROM sigweb.ortofotos
    ORDER BY created_at DESC
  `))

  app.post('/ortofotos', {
    preHandler: requireRole('ADMIN', 'FISCAL_TRIBUTARIO'),
  }, async (request, reply) => {
    const parsed = iniciarSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Dados do ortofoto inválidos.' })

    const { id, nome, tamanhoBytes } = parsed.data
    const sourcePath = `ortofotos/source/${request.user.uid}/${id}.tif`
    const [row] = await query<Ortofoto>(`
      INSERT INTO sigweb.ortofotos
        (id, nome, storage_path, source_path, tamanho_bytes, created_by)
      VALUES ($1, $2, $3, $3, $4, $5)
      ON CONFLICT (id) DO NOTHING
      RETURNING id, storage_path, source_path, status
    `, [id, nome, sourcePath, tamanhoBytes, request.user.uid])
    if (!row) {
      const existing = await queryOne<Ortofoto & { created_by: string }>(
        `SELECT id, storage_path, source_path, status, created_by
         FROM sigweb.ortofotos WHERE id = $1`,
        [id]
      )
      if (!existing || existing.created_by !== request.user.uid) {
        return reply.code(409).send({ error: 'Não foi possível registrar este GeoTIFF.' })
      }
      if (existing.status === 'failed') {
        return reply.code(409).send({ id, error: 'Este envio já está registrado; tente novamente pela lista de ortofotos.' })
      }
      return reply.code(202).send({ id, status: existing.status })
    }

    await query(
      `UPDATE sigweb.ortofotos SET status = 'processing', error = NULL, updated_at = NOW() WHERE id = $1`,
      [id]
    )
    try {
      await enfileirarConversao(row)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Não foi possível iniciar a conversão.'
      await query(
        `UPDATE sigweb.ortofotos SET status = 'failed', error = $2, updated_at = NOW() WHERE id = $1`,
        [id, message.slice(0, 1000)]
      )
      request.log.error({ err: error, ortofotoId: id }, 'Falha ao iniciar conversão de ortofoto')
      return reply.code(503).send({ id, error: message })
    }

    reply.code(202)
    return { id, status: 'processing' }
  })

  app.post('/ortofotos/:id/reprocessar', {
    preHandler: requireRole('ADMIN', 'FISCAL_TRIBUTARIO'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!idSchema.safeParse(id).success) return reply.code(400).send({ error: 'Identificador inválido.' })
    const row = await queryOne<Ortofoto>(
      `SELECT id, storage_path, source_path, status FROM sigweb.ortofotos WHERE id = $1`,
      [id]
    )
    if (!row) return reply.code(404).send({ error: 'Ortofoto não encontrado.' })
    if (row.status !== 'failed' || !row.source_path) {
      return reply.code(409).send({ error: 'Este arquivo não pode ser reprocessado.' })
    }

    try {
      await query(
        `UPDATE sigweb.ortofotos SET status = 'processing', error = NULL, updated_at = NOW() WHERE id = $1`,
        [id]
      )
      await enfileirarConversao(row)
      return { id, status: 'processing' }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Não foi possível reiniciar a conversão.'
      await query(
        `UPDATE sigweb.ortofotos SET status = 'failed', error = $2, updated_at = NOW() WHERE id = $1`,
        [id, message.slice(0, 1000)]
      )
      request.log.error({ err: error, ortofotoId: id }, 'Falha ao reiniciar conversão de ortofoto')
      return reply.code(503).send({ id, error: message })
    }
  })

  app.get('/ortofotos/:id/url', async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!idSchema.safeParse(id).success) return reply.code(400).send({ error: 'Identificador inválido.' })
    const row = await queryOne<{ storage_path: string; status: string }>(
      `SELECT storage_path, status FROM sigweb.ortofotos WHERE id = $1`,
      [id]
    )
    if (!row) return reply.code(404).send({ error: 'Ortofoto não encontrado.' })
    if (row.status !== 'ready') return reply.code(409).send({ error: 'Ortofoto ainda não está pronto.' })
    return { url: await getSignedUrl(row.storage_path, 24 * 60 * 60) }
  })

  app.delete('/ortofotos/:id', {
    preHandler: requireRole('ADMIN', 'FISCAL_TRIBUTARIO'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!idSchema.safeParse(id).success) return reply.code(400).send({ error: 'Identificador inválido.' })
    const row = await queryOne<Ortofoto>(
      `SELECT id, storage_path, source_path, status FROM sigweb.ortofotos WHERE id = $1`,
      [id]
    )
    if (!row) return reply.code(404).send({ error: 'Ortofoto não encontrado.' })
    if (row.status === 'processing') {
      return reply.code(409).send({ error: 'Aguarde a conversão terminar antes de excluir.' })
    }

    const paths = [...new Set([row.storage_path, row.source_path].filter((path): path is string => Boolean(path)))]
    const { error } = await supabaseAdmin.storage.from(process.env.SUPABASE_STORAGE_BUCKET ?? 'sigweb').remove(paths)
    if (error) {
      request.log.error({ err: error, ortofotoId: id }, 'Falha ao remover arquivos do Storage')
      return reply.code(502).send({ error: 'Não foi possível remover os arquivos do Storage.' })
    }
    await query(`DELETE FROM sigweb.ortofotos WHERE id = $1`, [id])
    return reply.code(204).send()
  })
}
