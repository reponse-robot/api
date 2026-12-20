import tb_caktoEvents, {
  CAKTO_EVENT_STATUS,
  CAKTO_EVENT_STATUSES,
  type CaktoEventStatus,
  type ICaktoEvent,
} from '../../../domains/schemas/tb_caktoEvents.ts'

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
    const doc = await tb_caktoEvents.findOne({ caktoEventId }).lean()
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
        .select('-payload -processingAt')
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
    const claimed = await tb_caktoEvents
      .findOneAndUpdate(
        {
          caktoEventId,
          status: { $in: [CAKTO_EVENT_STATUS.RECEIVED, CAKTO_EVENT_STATUS.FAILED] },
          $or: [{ processingAt: null }, { processingAt: { $lt: staleBefore } }],
        },
        { $set: { processingAt: now }, $inc: { attempts: 1 } },
        { new: true },
      )
      .lean()
    return asEvent(claimed)
  }

  /** Grava o resultado final (PROCESSED/IGNORED/FAILED) e libera o claim. */
  static async markResult(caktoEventId: string, input: CaktoEventResultInput): Promise<ICaktoEvent | null> {
    const set: Record<string, unknown> = {
      status: input.status,
      lastError: input.lastError,
      processingAt: null,
      processedAt: input.status === CAKTO_EVENT_STATUS.FAILED ? null : new Date(),
    }
    if (typeof input.planCode === 'string' && input.planCode) set['planCode'] = input.planCode
    const updated = await tb_caktoEvents
      .findOneAndUpdate({ caktoEventId }, { $set: set }, { new: true })
      .lean()
    return asEvent(updated)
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
