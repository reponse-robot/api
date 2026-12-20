import { randomUUID } from 'node:crypto'
import tb_caktoEvents, {
  CAKTO_EVENT_STATUS,
  CAKTO_EVENT_STATUSES,
  type CaktoEventStatus,
  type ICaktoEvent,
} from '../../../domains/schemas/tb_caktoEvents.ts'
import { CAKTO_LIFECYCLE_EVENT_NAMES } from './caktoPayload.ts'

// ============================================================================
// Repositório do log/idempotência do webhook Cakto.
//
// `claim` é INSERT-FIRST (create + catch 11000 = já existe). O processamento
// usa reserva atômica (`processingAt`) para que dois workers/retries não
// apliquem o mesmo evento em paralelo.
// ============================================================================

export interface CaktoEventCreateInput {
  providerEventKey: string
  event: string
  orderId: string | null
  orderStatus: string | null
  email: string | null
  productId: string | null
  productName: string | null
  offerId: string | null
  amount: number | null
  payload: Record<string, unknown>
}

export interface CaktoEventFilters {
  status?: CaktoEventStatus | undefined
  event?: string | undefined
  q?: string | undefined
  from?: Date | undefined
  to?: Date | undefined
}

export interface CaktoEventListFilters extends CaktoEventFilters {
  limit?: number | undefined
  offset?: number | undefined
}

export interface CaktoEventResultInput {
  status: Exclude<CaktoEventStatus, 'RECEIVED'>
  lastError: string | null
  planCode?: string | null | undefined
}

const PROCESSING_LEASE_MS = 60_000

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function asEvent(doc: unknown): ICaktoEvent | null {
  return (doc as ICaktoEvent | null) ?? null
}

export default class CaktoEventRepository {
  static async createIfAbsent(
    input: CaktoEventCreateInput,
  ): Promise<{ created: boolean; caktoEventId: string | null }> {
    try {
      const doc = await tb_caktoEvents.create({
        ...input,
        status: CAKTO_EVENT_STATUS.RECEIVED,
        attempts: 0,
        lastError: null,
        planCode: null,
        processingAt: null,
        claimToken: null,
        receivedAt: new Date(),
        processedAt: null,
      })
      return { created: true, caktoEventId: doc.caktoEventId }
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        return { created: false, caktoEventId: null }
      }
      throw error
    }
  }

  static async getById(caktoEventId: string): Promise<ICaktoEvent | null> {
    if (!caktoEventId) return null
    const doc = await tb_caktoEvents.findOne({ caktoEventId }).select('-claimToken').lean()
    return asEvent(doc)
  }

  static buildFilter(options: CaktoEventFilters = {}): Record<string, unknown> {
    const filter: Record<string, unknown> = {}
    if (options.status) filter['status'] = options.status
    if (options.event) filter['event'] = options.event.trim().toLowerCase()
    if (options.from || options.to) {
      filter['receivedAt'] = {
        ...(options.from ? { $gte: options.from } : {}),
        ...(options.to ? { $lte: options.to } : {}),
      }
    }
    const term = options.q?.trim()
    if (term) {
      const regex = { $regex: escapeRegex(term), $options: 'i' }
      filter['$or'] = [
        { orderId: regex },
        { event: regex },
        { email: regex },
        { productId: regex },
        { offerId: regex },
        { productName: regex },
      ]
    }
    return filter
  }

  static async listFiltered(
    options: CaktoEventListFilters = {},
  ): Promise<{ items: ICaktoEvent[]; total: number }> {
    const filter = this.buildFilter(options)
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200)
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    const [items, total] = await Promise.all([
      tb_caktoEvents
        .find(filter)
        .sort({ receivedAt: -1, _id: -1 })
        .skip(offset)
        .limit(limit)
        .select('-payload -processingAt -claimToken')
        .lean(),
      tb_caktoEvents.countDocuments(filter),
    ])
    return { items: items as unknown as ICaktoEvent[], total }
  }

  /**
   * Claim atômico do processamento: só uma execução marca `processingAt`.
   * Um processingAt antigo (> 60s) é considerado travado e pode ser retomado.
   */
  static async claimForProcessing(caktoEventId: string): Promise<ICaktoEvent | null> {
    if (!caktoEventId) return null
    const now = new Date()
    const staleBefore = new Date(now.getTime() - PROCESSING_LEASE_MS)
    const claimToken = randomUUID()
    const claimed = await tb_caktoEvents
      .findOneAndUpdate(
        {
          caktoEventId,
          status: { $in: [CAKTO_EVENT_STATUS.RECEIVED, CAKTO_EVENT_STATUS.FAILED] },
          $or: [{ processingAt: null }, { processingAt: { $lt: staleBefore } }],
        },
        { $set: { processingAt: now, claimToken }, $inc: { attempts: 1 } },
        { new: true },
      )
      .lean()
    return asEvent(claimed)
  }

  /**
   * O worker ainda é dono do claim? Exige token atual e lease não expirado.
   * Deve ser checado antes de aplicar efeitos no domínio.
   */
  static async ownsClaim(caktoEventId: string, claimToken: string): Promise<boolean> {
    if (!caktoEventId || !claimToken) return false
    const staleBefore = new Date(Date.now() - PROCESSING_LEASE_MS)
    const exists = await tb_caktoEvents.exists({
      caktoEventId,
      claimToken,
      status: { $in: [CAKTO_EVENT_STATUS.RECEIVED, CAKTO_EVENT_STATUS.FAILED] },
      processingAt: { $gte: staleBefore },
    })
    return Boolean(exists)
  }

  /**
   * Grava o resultado final (PROCESSED/IGNORED/FAILED) SOMENTE se o token do
   * claim ainda for do chamador. Retorna null (no-op) quando o claim foi
   * perdido/expirado — nunca sobrescreve o resultado de outro worker.
   */
  static async markResult(
    caktoEventId: string,
    claimToken: string,
    input: CaktoEventResultInput,
  ): Promise<ICaktoEvent | null> {
    if (!caktoEventId || !claimToken) return null
    const set: Record<string, unknown> = {
      status: input.status,
      lastError: input.lastError,
      processingAt: null,
      claimToken: null,
      processedAt: input.status === CAKTO_EVENT_STATUS.FAILED ? null : new Date(),
    }
    if (typeof input.planCode === 'string' && input.planCode) set['planCode'] = input.planCode
    const updated = await tb_caktoEvents
      .findOneAndUpdate({ caktoEventId, claimToken }, { $set: set }, { new: true })
      .select('-claimToken')
      .lean()
    return asEvent(updated)
  }

  /**
   * Eventos de ciclo de vida (cancelamento/inadimplência/revogação) ainda não
   * aplicados para o mesmo e-mail ou pedido. A ativação usa isso para
   * re-enfileirar eventos que chegaram antes do provisionamento.
   */
  static async findPendingLifecycleEventIds(input: {
    email: string | null
    orderId: string | null
    excludeId: string
  }): Promise<string[]> {
    const or: Record<string, unknown>[] = []
    if (input.email) or.push({ email: input.email.trim().toLowerCase() })
    if (input.orderId) or.push({ orderId: input.orderId })
    if (or.length === 0) return []
    const rows = await tb_caktoEvents
      .find({
        caktoEventId: { $ne: input.excludeId },
        status: { $in: [CAKTO_EVENT_STATUS.RECEIVED, CAKTO_EVENT_STATUS.FAILED] },
        event: { $in: [...CAKTO_LIFECYCLE_EVENT_NAMES] },
        $or: or,
      })
      .sort({ receivedAt: 1 })
      .limit(20)
      .select({ caktoEventId: 1 })
      .lean()
    return rows
      .map((row) => (row as { caktoEventId?: unknown }).caktoEventId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  }

  /** IDs aguardando processamento (RECEIVED), em ordem FIFO de chegada. */
  static async listPendingIds(limit = 100): Promise<string[]> {
    const rows = await tb_caktoEvents
      .find({ status: CAKTO_EVENT_STATUS.RECEIVED })
      .sort({ receivedAt: 1, _id: 1 })
      .limit(Math.min(Math.max(1, Math.floor(limit)), 500))
      .select({ caktoEventId: 1 })
      .lean()
    return rows
      .map((row) => (row as { caktoEventId?: unknown }).caktoEventId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  }

  static async deleteOne(caktoEventId: string): Promise<boolean> {
    if (!caktoEventId) return false
    const result = await tb_caktoEvents.deleteOne({ caktoEventId })
    return (result.deletedCount ?? 0) > 0
  }

  static async deleteMany(options: {
    ids?: string[] | undefined
    all?: boolean | undefined
    olderThanDays?: number | null | undefined
    status?: CaktoEventStatus | undefined
    event?: string | undefined
    q?: string | undefined
    from?: Date | undefined
    to?: Date | undefined
  }): Promise<number> {
    const ids = (options.ids ?? []).map((id) => id.trim()).filter(Boolean)
    let filter: Record<string, unknown>
    if (ids.length > 0) {
      filter = { caktoEventId: { $in: ids } }
    } else {
      filter = this.buildFilter({
        ...(options.status ? { status: options.status } : {}),
        ...(options.event ? { event: options.event } : {}),
        ...(options.q ? { q: options.q } : {}),
        ...(options.from ? { from: options.from } : {}),
        ...(options.to ? { to: options.to } : {}),
      })
      if (options.olderThanDays && options.olderThanDays > 0) {
        const cutoff = new Date(Date.now() - options.olderThanDays * 24 * 60 * 60 * 1000)
        const receivedAt = (filter['receivedAt'] as Record<string, unknown> | undefined) ?? {}
        filter['receivedAt'] = { ...receivedAt, $lt: cutoff }
      }
      if (!options.all && Object.keys(filter).length === 0) return 0
    }
    const result = await tb_caktoEvents.deleteMany(filter)
    return result.deletedCount ?? 0
  }

  static async purgeOlderThan(cutoff: Date): Promise<number> {
    if (!(cutoff instanceof Date) || Number.isNaN(cutoff.getTime())) return 0
    const result = await tb_caktoEvents.deleteMany({ receivedAt: { $lt: cutoff } })
    return result.deletedCount ?? 0
  }

  static async countByStatus(): Promise<Record<CaktoEventStatus, number>> {
    const counts: Record<CaktoEventStatus, number> = {
      RECEIVED: 0,
      PROCESSED: 0,
      FAILED: 0,
      IGNORED: 0,
    }
    await Promise.all(
      CAKTO_EVENT_STATUSES.map(async (status) => {
        counts[status] = await tb_caktoEvents.countDocuments({ status })
      }),
    )
    return counts
  }
}
