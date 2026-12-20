import type { Request, Response } from 'express'
import { env, CAKTO_WEBHOOK_PATH } from '../../../config/env.ts'
import { sendData, sendError, str } from '../../../helpers/http.ts'
import tb_plans from '../../../domains/schemas/tb_plans.ts'
import CaktoEventRepository from './caktoEventRepository.ts'
import CaktoMappingRepository from './caktoMappingRepository.ts'
import CaktoProcessor from './caktoProcessor.ts'
import { caktoEventsRetentionDays } from './caktoRetention.ts'
import {
  authenticateCaktoRequest,
  hasCaktoWebhookSecret,
  parseCaktoSecrets,
} from './caktoSignature.ts'
import {
  allowlistCaktoPayload,
  buildCaktoEventKey,
  extractCaktoEventInfo,
  normalizeCaktoEvents,
} from './caktoPayload.ts'
import {
  CAKTO_EVENT_STATUS,
  CAKTO_EVENT_STATUSES,
  type CaktoEventStatus,
} from '../../../domains/schemas/tb_caktoEvents.ts'
import {
  CAKTO_MAPPING_KINDS,
  type CaktoMappingKind,
} from '../../../domains/schemas/tb_caktoMappings.ts'
import {
  CAKTO_PAID_PLAN_CODES,
  isAllowedCaktoPlanCode,
  normalizeCaktoPlanCode,
} from './caktoPlanResolver.ts'

// ============================================================================
// Webhook Cakto + rotas admin (docs/INTEGRACAO_CAKTO.md).
//
//   POST /api/v1/payments/webhooks/cakto  (público; HMAC/secret; corpo CRU)
//   GET  /api/v1/payments/webhooks/cakto  (health/diagnóstico sem segredos)
//   Admin em /api/v1/payments/cakto/*     (authMiddleware + requireAdmin)
// ============================================================================

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseDateQuery(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function pickStatus(value: unknown): CaktoEventStatus | undefined {
  const status = typeof value === 'string' ? value.trim().toUpperCase() : ''
  return (CAKTO_EVENT_STATUSES as string[]).includes(status)
    ? (status as CaktoEventStatus)
    : undefined
}

function pickMappingKind(value: unknown): CaktoMappingKind | null {
  const kind = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return (CAKTO_MAPPING_KINDS as readonly string[]).includes(kind) ? (kind as CaktoMappingKind) : null
}

async function listAvailablePaidPlans(): Promise<
  Array<{ code: string; name: string; priceMonthly: number }>
> {
  const rows = await tb_plans
    .find({ code: { $in: [...CAKTO_PAID_PLAN_CODES] }, active: true })
    .lean()
  const byCode = new Map(rows.map((row) => [String(row.code).toLowerCase(), row]))
  const plans: Array<{ code: string; name: string; priceMonthly: number }> = []
  for (const code of CAKTO_PAID_PLAN_CODES) {
    const row = byCode.get(code)
    if (!row) continue
    plans.push({
      code,
      name: String(row.name ?? code),
      priceMonthly: Number(row.priceMonthly ?? 0),
    })
  }
  return plans
}

async function validateMappingPlanCode(value: unknown): Promise<string | null> {
  const code = normalizeCaktoPlanCode(str(value))
  if (!isAllowedCaktoPlanCode(code)) return null
  const planDoc = await tb_plans.findOne({ code, active: true }).lean()
  return planDoc ? code : null
}

const SERVERLESS = Boolean(process.env['VERCEL'] || process.env['AWS_LAMBDA_FUNCTION_NAME'])

export default class CaktoController {
  /** GET público de diagnóstico (sem segredos). */
  static health(_req: Request, res: Response): Response {
    return sendData(res, {
      provider: 'cakto',
      ok: true,
      configured: hasCaktoWebhookSecret(),
      path: CAKTO_WEBHOOK_PATH,
    })
  }

  /** POST público do webhook — recebe corpo CRU (express.raw). */
  static async receive(req: Request, res: Response): Promise<Response> {
    if (!hasCaktoWebhookSecret()) {
      return sendError(res, 503, 'Webhook Cakto não configurado.', { code: 'PROVIDER_UNAVAILABLE' })
    }

    const raw = Buffer.isBuffer(req.body) ? req.body : null
    if (!raw || raw.length === 0) {
      return sendError(res, 400, 'Payload vazio.', { code: 'VALIDATION_ERROR' })
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw.toString('utf8'))
    } catch {
      return sendError(res, 400, 'JSON inválido.', { code: 'VALIDATION_ERROR' })
    }

    const auth = authenticateCaktoRequest({
      rawBody: raw,
      headers: req.headers,
      parsedBody: parsed,
    })
    if (!auth.ok) {
      console.warn(`[Cakto] webhook recusado: ${auth.reason}`)
      if (auth.status === 503) {
        return sendError(res, 503, 'Webhook Cakto não configurado.', { code: 'PROVIDER_UNAVAILABLE' })
      }
      return sendError(res, 401, 'Webhook não autorizado.', { code: 'AUTHENTICATION_REQUIRED' })
    }

    const events = normalizeCaktoEvents(parsed)
    if (events.length === 0) {
      return sendError(res, 400, 'Payload Cakto inválido.', { code: 'VALIDATION_ERROR' })
    }

    let created = 0
    let duplicates = 0
    const createdIds: string[] = []

    try {
      for (const item of events) {
        const info = extractCaktoEventInfo(item.event, item.data)
        const payload = allowlistCaktoPayload(item.data)
        const providerEventKey = buildCaktoEventKey(item.event, item.data)
        const result = await CaktoEventRepository.createIfAbsent({
          providerEventKey,
          event: item.event,
          orderId: info.orderId,
          orderStatus: info.orderStatus,
          email: info.email,
          productId: info.productId,
          productName: info.productName,
          offerId: info.offerId,
          amount: info.amount,
          payload,
        })
        if (result.created) {
          created += 1
          if (result.caktoEventId) createdIds.push(result.caktoEventId)
        } else {
          duplicates += 1
        }
      }
    } catch (error) {
      console.error(
        '[Cakto] falha ao registrar evento:',
        error instanceof Error ? error.message : String(error),
      )
      // Lote parcial: enfileira os IDs já criados antes de responder 500 para
      // não deixá-los RECEIVED sem processamento (especialmente serverless).
      CaktoProcessor.enqueueMany(createdIds)
      return sendError(res, 500, 'Falha ao registrar evento Cakto.', { code: 'INTERNAL_ERROR' })
    }

    // Processamento em background (fila em memória FIFO). Em serverless o
    // processo pode congelar após a resposta, então aguardamos a fila drenar
    // (com teto curto); o que sobrar fica RECEIVED para o sweep/admin.
    CaktoProcessor.enqueueMany(createdIds)
    if (createdIds.length > 0 && (SERVERLESS || process.env['CAKTO_WEBHOOK_SYNC'] === '1')) {
      await Promise.race([
        CaktoProcessor.whenIdle(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5_000)
          timer.unref?.()
        }),
      ])
    }

    return sendData(res, { received: events.length, created, duplicates })
  }

  // --- ADMIN: status/processamento --------------------------------------------

  static async getStatus(_req: Request, res: Response): Promise<Response> {
    const webhookUrl =
      env.CAKTO_WEBHOOK_URL ||
      (env.PUBLIC_API_URL ? `${env.PUBLIC_API_URL}${CAKTO_WEBHOOK_PATH}` : null)
    return sendData(res, {
      provider: 'cakto',
      configured: hasCaktoWebhookSecret(),
      secretCount: parseCaktoSecrets(env.CAKTO_WEBHOOK_SECRET).length,
      webhookPath: CAKTO_WEBHOOK_PATH,
      webhookUrl,
      allowBodySecret: env.CAKTO_ALLOW_BODY_SECRET,
      toleranceSeconds: env.CAKTO_WEBHOOK_TOLERANCE_SECONDS,
      retentionDays: caktoEventsRetentionDays(),
      counts: await CaktoEventRepository.countByStatus(),
    })
  }

  /** ADMIN (serverless/manutenção): processa eventos RECEIVED pendentes. */
  static async processPending(req: Request, res: Response): Promise<Response> {
    const body = asRecord(req.body) ?? {}
    const rawLimit = Number(body['limit'])
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 100
    return sendData(res, await CaktoProcessor.processPending(limit))
  }

  // --- ADMIN: eventos ----------------------------------------------------------

  static async listEvents(req: Request, res: Response): Promise<Response> {
    const rawLimit = Number(req.query['limit'])
    const rawOffset = Number(req.query['offset'])
    const q = typeof req.query['q'] === 'string' ? req.query['q'] : undefined
    const event =
      typeof req.query['event'] === 'string' && req.query['event'].trim()
        ? req.query['event'].trim()
        : undefined
    const status = pickStatus(req.query['status'])
    const from = parseDateQuery(req.query['from'])
    const to = parseDateQuery(req.query['to'])

    const { items, total } = await CaktoEventRepository.listFiltered({
      ...(Number.isFinite(rawLimit) ? { limit: rawLimit } : {}),
      ...(Number.isFinite(rawOffset) ? { offset: rawOffset } : {}),
      ...(status ? { status } : {}),
      ...(event ? { event } : {}),
      ...(q && q.trim() ? { q } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    })

    const limit = Math.min(Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50), 200)
    const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0)
    return sendData(res, {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
      retentionDays: caktoEventsRetentionDays(),
    })
  }

  static async getEvent(req: Request, res: Response): Promise<Response> {
    const id = str(req.params['id'])
    if (!id) return sendError(res, 400, 'Informe o id do evento.')
    const event = await CaktoEventRepository.getById(id)
    if (!event) return sendError(res, 404, 'Evento não encontrado.')
    return sendData(res, { event })
  }

  /** Reprocessa evento FAILED/RECEIVED (idempotente, não duplica concessão). */
  static async retryEvent(req: Request, res: Response): Promise<Response> {
    const id = str(req.params['id'])
    if (!id) return sendError(res, 400, 'Informe o id do evento.')
    const existing = await CaktoEventRepository.getById(id)
    if (!existing) return sendError(res, 404, 'Evento não encontrado.')
    if (
      existing.status !== CAKTO_EVENT_STATUS.FAILED &&
      existing.status !== CAKTO_EVENT_STATUS.RECEIVED
    ) {
      return sendError(res, 409, 'Somente eventos com falha ou recebidos podem ser reprocessados.')
    }
    const result = await CaktoProcessor.processById(id)
    if (!result.claimed) {
      return sendError(res, 409, 'Evento em processamento. Tente novamente em instantes.')
    }
    return sendData(res, { retried: true, event: result.event })
  }

  static async deleteEvent(req: Request, res: Response): Promise<Response> {
    const id = str(req.params['id'])
    if (!id) return sendError(res, 400, 'Informe o id do evento.')
    const deleted = await CaktoEventRepository.deleteOne(id)
    if (!deleted) return sendError(res, 404, 'Evento não encontrado.')
    return sendData(res, { deleted: 1 })
  }

  static async deleteEvents(req: Request, res: Response): Promise<Response> {
    const body = asRecord(req.body) ?? {}
    const rawIds = Array.isArray(body['ids']) ? body['ids'] : []
    const ids = rawIds.map((id) => String(id ?? '').trim()).filter(Boolean)
    const all = body['all'] === true
    const rawOlderThan = Number(body['olderThanDays'])
    const olderThanDays = Number.isFinite(rawOlderThan) && rawOlderThan > 0 ? Math.floor(rawOlderThan) : null
    const status = pickStatus(body['status'])
    const event = typeof body['event'] === 'string' && body['event'].trim() ? body['event'].trim() : undefined
    const q = typeof body['q'] === 'string' ? body['q'] : undefined
    const from = parseDateQuery(body['from'])
    const to = parseDateQuery(body['to'])

    if (ids.length === 0 && !all && !olderThanDays && !status && !event && !q?.trim() && !from && !to) {
      return sendError(res, 400, 'Informe ids, filtros, olderThanDays ou all=true.')
    }

    const deleted = await CaktoEventRepository.deleteMany({
      ...(ids.length > 0 ? { ids } : {}),
      ...(all ? { all: true } : {}),
      ...(olderThanDays ? { olderThanDays } : {}),
      ...(status ? { status } : {}),
      ...(event ? { event } : {}),
      ...(q && q.trim() ? { q } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    })
    return sendData(res, { deleted })
  }

  // --- ADMIN: mapeamentos produto/oferta → plano --------------------------------

  static async listMappings(_req: Request, res: Response): Promise<Response> {
    const [mappings, plans] = await Promise.all([
      CaktoMappingRepository.listAll(),
      listAvailablePaidPlans(),
    ])
    return sendData(res, { mappings, plans })
  }

  static async createMapping(req: Request, res: Response): Promise<Response> {
    const body = asRecord(req.body) ?? {}
    const externalId = str(body['externalId']).trim()
    if (!externalId) return sendError(res, 400, 'Informe o ID do produto/oferta na Cakto.')

    const kind = body['kind'] === undefined ? 'product' : pickMappingKind(body['kind'])
    if (!kind) return sendError(res, 400, 'Tipo inválido: use product ou offer.')

    const planCode = await validateMappingPlanCode(body['planCode'])
    if (!planCode) {
      return sendError(res, 400, 'Informe um plano pago ativo: Criador, Pro ou Agência.')
    }

    const label = str(body['label'])
    const mapping = await CaktoMappingRepository.upsert({ externalId, kind, planCode, label })
    return sendData(res, mapping)
  }

  static async updateMapping(req: Request, res: Response): Promise<Response> {
    const id = str(req.params['id'])
    if (!id) return sendError(res, 400, 'Informe o id do mapeamento.')
    const existing = await CaktoMappingRepository.getById(id)
    if (!existing) return sendError(res, 404, 'Mapeamento não encontrado.')

    const body = asRecord(req.body) ?? {}
    const patch: {
      externalId?: string
      kind?: CaktoMappingKind
      planCode?: string
      label?: string
      active?: boolean
    } = {}

    if (body['externalId'] !== undefined) {
      const externalId = str(body['externalId']).trim()
      if (!externalId) return sendError(res, 400, 'Informe o ID do produto/oferta na Cakto.')
      patch.externalId = externalId
    }
    if (body['kind'] !== undefined) {
      const kind = pickMappingKind(body['kind'])
      if (!kind) return sendError(res, 400, 'Tipo inválido: use product ou offer.')
      patch.kind = kind
    }
    if (body['planCode'] !== undefined) {
      const planCode = await validateMappingPlanCode(body['planCode'])
      if (!planCode) {
        return sendError(res, 400, 'Informe um plano pago ativo: Criador, Pro ou Agência.')
      }
      patch.planCode = planCode
    }
    if (body['label'] !== undefined) {
      if (typeof body['label'] !== 'string') return sendError(res, 400, 'Rótulo inválido.')
      patch.label = body['label'].trim()
    }
    if (body['active'] !== undefined) {
      if (typeof body['active'] !== 'boolean') return sendError(res, 400, 'Campo active deve ser booleano.')
      patch.active = body['active']
    }

    const nextKind = patch.kind ?? existing.kind
    const nextExternalId = patch.externalId ?? existing.externalId
    if (nextKind !== existing.kind || nextExternalId !== existing.externalId) {
      const duplicate = await CaktoMappingRepository.findByKindAndExternalId(nextKind, nextExternalId)
      if (duplicate && duplicate.id !== id) {
        return sendError(res, 409, 'Já existe um mapeamento para este tipo e ID.')
      }
    }

    try {
      const updated = await CaktoMappingRepository.updateById(id, patch)
      if (!updated) return sendError(res, 404, 'Mapeamento não encontrado.')
      return sendData(res, updated)
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        return sendError(res, 409, 'Já existe um mapeamento para este tipo e ID.')
      }
      throw error
    }
  }

  static async deleteMapping(req: Request, res: Response): Promise<Response> {
    const id = str(req.params['id'])
    if (!id) return sendError(res, 400, 'Informe o id do mapeamento.')
    const deleted = await CaktoMappingRepository.deleteById(id)
    if (!deleted) return sendError(res, 404, 'Mapeamento não encontrado.')
    return sendData(res, { deleted: true, id })
  }
}
