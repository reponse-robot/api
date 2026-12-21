import { env } from '../../config/env.ts'
import tb_broadcasts, { type IBroadcastCampaign } from '../../domains/schemas/tb_broadcasts.ts'
import tb_broadcastRecipients from '../../domains/schemas/tb_broadcastRecipients.ts'
import tb_broadcastQueue from '../../domains/schemas/tb_broadcastQueue.ts'
import { planBroadcastBatches } from './broadcastPlan.ts'

export interface BroadcastCounts {
  totalRecipients: number
  pendingCount: number
  sentCount: number
  failedCount: number
  skippedCount: number
}

function countsFromRows(rows: Array<{ _id: string; count: number }>): BroadcastCounts {
  const byStatus = new Map(rows.map((row) => [row._id, row.count]))
  const pendingCount = byStatus.get('PENDING') ?? 0
  const sentCount = byStatus.get('SENT') ?? 0
  const failedCount = byStatus.get('FAILED') ?? 0
  const skippedCount = byStatus.get('SKIPPED') ?? 0
  return {
    totalRecipients: pendingCount + sentCount + failedCount + skippedCount,
    pendingCount,
    sentCount,
    failedCount,
    skippedCount,
  }
}

/** Recalcula contadores da campanha a partir dos destinatários (fonte da verdade). */
export async function refreshBroadcastCounts(campaignId: string): Promise<BroadcastCounts> {
  const rows = await tb_broadcastRecipients.aggregate<{ _id: string; count: number }>([
    { $match: { campaignId } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ])
  const counts = countsFromRows(rows)
  await tb_broadcasts.updateOne({ id: campaignId }, { $set: counts })
  return counts
}

export async function enqueueBroadcastJobs(input: {
  campaign: Pick<
    IBroadcastCampaign,
    'id' | 'userId' | 'socialAccountId' | 'batchSize' | 'intervalMinutes' | 'generation'
  >
  recipientIds: string[]
  startAt: Date
}): Promise<{ jobs: number; nextBatchAt: Date | null }> {
  const batchSize = Math.max(1, Number(input.campaign.batchSize) || env.BROADCAST_BATCH_SIZE)
  const intervalMinutes = Math.max(
    1,
    Number(input.campaign.intervalMinutes) || env.BROADCAST_INTERVAL_MINUTES,
  )
  const planned = planBroadcastBatches(input.recipientIds, batchSize, intervalMinutes, input.startAt)
  if (planned.length === 0) return { jobs: 0, nextBatchAt: null }

  await tb_broadcastQueue.insertMany(
    planned.map((batch) => ({
      campaignId: input.campaign.id,
      userId: input.campaign.userId,
      socialAccountId: input.campaign.socialAccountId,
      batchIndex: batch.batchIndex,
      generation: input.campaign.generation,
      recipientIds: batch.items,
      status: 'PENDING',
      attempts: 0,
      maxAttempts: env.BROADCAST_MAX_ATTEMPTS,
      nextRunAt: batch.scheduledAt,
      claimToken: null,
      lockedAt: null,
      lastError: null,
    })),
    { ordered: false },
  )
  return { jobs: planned.length, nextBatchAt: planned[0]?.scheduledAt ?? null }
}

export async function nextPendingBroadcastJobAt(
  campaignId: string,
  generation?: number,
): Promise<Date | null> {
  const filter: Record<string, unknown> = { campaignId, status: 'PENDING' }
  if (typeof generation === 'number') filter['generation'] = generation
  const job = await tb_broadcastQueue
    .findOne(filter)
    .sort({ nextRunAt: 1, batchIndex: 1 })
    .select({ nextRunAt: 1 })
    .lean()
  return job?.nextRunAt ?? null
}

/**
 * Pausa uma campanha em andamento/erro: invalida a geração atual (jobs em voo
 * não continuam enviando), remove jobs PENDING e preserva os destinatários
 * ainda PENDING para retomada FIFO depois.
 */
export async function pauseBroadcastCampaign(
  campaignId: string,
  reason: string | null,
  expectedGeneration?: number,
): Promise<IBroadcastCampaign | null> {
  const filter: Record<string, unknown> = { id: campaignId, status: 'SENDING' }
  if (typeof expectedGeneration === 'number') filter['generation'] = expectedGeneration
  const updated = await tb_broadcasts
    .findOneAndUpdate(
      filter,
      {
        $set: { status: 'PAUSED', nextBatchAt: null, lastError: reason },
        $inc: { generation: 1 },
      },
      { new: true },
    )
    .lean()
  if (!updated) return null
  await tb_broadcastQueue.deleteMany({ campaignId, status: 'PENDING' })
  await refreshBroadcastCounts(campaignId)
  return updated
}
