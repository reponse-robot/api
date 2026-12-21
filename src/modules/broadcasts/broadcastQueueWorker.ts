import crypto from 'node:crypto'
import { env } from '../../config/env.ts'
import tb_broadcasts from '../../domains/schemas/tb_broadcasts.ts'
import tb_broadcastQueue, { type IBroadcastQueueJob } from '../../domains/schemas/tb_broadcastQueue.ts'
import tb_broadcastRecipients from '../../domains/schemas/tb_broadcastRecipients.ts'
import tb_socialAccounts from '../../domains/schemas/tb_socialAccounts.ts'
import type { MetaAccountToken } from '../../providers/metaGraph.ts'
import { isTokenError, sendDirectMessage } from '../../providers/metaGraph.ts'
import {
  canPlanResource,
  consumeMonthlyAction,
  getPlanAccess,
  refundMonthlyAction,
} from '../plans/planAccessService.ts'
import { renderTemplate } from '../../helpers/spintax.ts'
import {
  nextPendingBroadcastJobAt,
  pauseBroadcastCampaign,
  refreshBroadcastCounts,
} from './broadcastService.ts'

/**
 * Worker dos disparos em lote — mesmo modelo da fila FIFO de webhooks:
 * MongoDB (`tb_broadcastQueue`), claim atômico com `claimToken`, retry com
 * backoff, um worker em processo (loop) e processamento FIFO em lotes.
 *
 * Cada job é um lote de até 100 destinatários. Os jobs são agendados a cada
 * 15 minutos (configurável) já na criação, então o próprio `nextRunAt` impõe
 * o ritmo de 100 DMs / 15 min sem rajada para todos os seguidores.
 */
const IDLE_DELAY_MS = env.BROADCAST_WORKER_IDLE_MS
const JOBS_PER_CYCLE = 10
const CONSECUTIVE_FAILURE_LIMIT = 5
const RETRY_BASE_MS = 30_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Reserva até `limit` jobs PENDING vencidos, em FIFO (nextRunAt, criação, _id). */
export async function claimBroadcastJobs(limit = JOBS_PER_CYCLE): Promise<IBroadcastQueueJob[]> {
  const now = new Date()
  const candidates = await tb_broadcastQueue
    .find({ status: 'PENDING', nextRunAt: { $lte: now } })
    .sort({ nextRunAt: 1, createdAt: 1, _id: 1 })
    .limit(limit)
    .select({ _id: 1 })
    .lean()
  if (candidates.length === 0) return []

  const ids = candidates.map((candidate) => candidate._id)
  const claimToken = crypto.randomUUID()
  await tb_broadcastQueue.updateMany(
    { _id: { $in: ids }, status: 'PENDING', nextRunAt: { $lte: now } },
    {
      $set: { status: 'PROCESSING', claimToken, lockedAt: now },
      $inc: { attempts: 1 },
    },
  )
  return tb_broadcastQueue
    .find({ claimToken, status: 'PROCESSING' })
    .sort({ nextRunAt: 1, createdAt: 1, _id: 1 })
}

/** Devolve para PENDING jobs e destinatários presos em PROCESSING há muito tempo. */
export async function recoverStuckBroadcastJobs(now = new Date()): Promise<number> {
  const threshold = new Date(now.getTime() - env.BROADCAST_LOCK_TIMEOUT_MS)
  const result = await tb_broadcastQueue.updateMany(
    { status: 'PROCESSING', lockedAt: { $lt: threshold } },
    {
      $set: {
        status: 'PENDING',
        claimToken: null,
        lockedAt: null,
        nextRunAt: now,
      },
    },
  )
  await tb_broadcastRecipients.updateMany(
    { status: 'PROCESSING', lockedAt: { $lt: threshold } },
    { $set: { status: 'PENDING', claimToken: null, lockedAt: null } },
  )
  return result.modifiedCount
}

async function markJobDone(job: IBroadcastQueueJob, lastError?: string | null): Promise<void> {
  await tb_broadcastQueue.updateOne(
    { id: job.id, status: 'PROCESSING', claimToken: job.claimToken },
    {
      $set: {
        status: 'DONE',
        claimToken: null,
        lockedAt: null,
        lastError: lastError ? lastError.slice(0, 500) : null,
      },
    },
  )
}

/** Processa UM lote (job) de até 100 destinatários em ordem FIFO. */
export async function processBroadcastJob(job: IBroadcastQueueJob): Promise<void> {
  const campaign = await tb_broadcasts.findOne({ id: job.campaignId }).lean()
  if (!campaign) {
    await markJobDone(job, 'campaign-not-found')
    return
  }
  if (campaign.status !== 'SENDING' || campaign.generation !== job.generation) {
    await markJobDone(job, 'campaign-stopped')
    return
  }

  const account = await tb_socialAccounts
    .findOne({ id: campaign.socialAccountId, userId: campaign.userId })
    .lean()
  if (!account) {
    await pauseBroadcastCampaign(campaign.id, 'account-not-found', job.generation)
    await markJobDone(job, 'account-not-found')
    return
  }
  if (!account.isActive) {
    await pauseBroadcastCampaign(campaign.id, 'account-inactive', job.generation)
    await markJobDone(job, 'account-inactive')
    return
  }

  const access = await getPlanAccess(campaign.userId)
  if (!access.isAdmin && !canPlanResource(access, 'broadcasts')) {
    await pauseBroadcastCampaign(campaign.id, 'plan-required', job.generation)
    await markJobDone(job, 'plan-required')
    return
  }

  const tokenAccount: MetaAccountToken = {
    externalId: account.externalId,
    platform: account.platform,
    accessTokenEnc: account.accessTokenEnc,
    metadata: account.metadata ?? {},
  }

  let stopReason: string | null = null
  let consecutiveFailures = 0

  for (const recipientId of job.recipientIds) {
    // Pausa/cancelamento/reinício invalidam a geração: não continua o lote.
    const live = await tb_broadcasts
      .findOne({ id: campaign.id })
      .select({ status: 1, generation: 1 })
      .lean()
    if (!live || live.status !== 'SENDING' || live.generation !== job.generation) {
      stopReason = 'campaign-stopped'
      break
    }

    const recipient = await tb_broadcastRecipients
      .findOne({ id: recipientId, campaignId: campaign.id })
      .lean()
    if (!recipient || recipient.status !== 'PENDING') continue

    // Cada DM enviada consome 1 execução da cota mensal (admin não consome).
    let consumedNow = false
    if (!access.isAdmin) {
      const reserved = await consumeMonthlyAction(campaign.userId, access.monthlyQuota)
      if (!reserved) {
        stopReason = 'quota-exhausted'
        break
      }
      consumedNow = true
    }

    const claimed = await tb_broadcastRecipients
      .findOneAndUpdate(
        { id: recipient.id, status: 'PENDING' },
        {
          $set: { status: 'PROCESSING', claimToken: job.claimToken, lockedAt: new Date() },
          $inc: { attempts: 1 },
        },
        { new: true },
      )
      .lean()
    if (!claimed) {
      if (consumedNow) await refundMonthlyAction(campaign.userId).catch(() => undefined)
      continue
    }

    const message = renderTemplate(
      [campaign.messageText],
      { nome: 'tudo bem', username: 'tudo bem', link: '' },
      Math.random,
    )
    try {
      await sendDirectMessage({
        account: tokenAccount,
        commentId: null,
        recipientId: recipient.externalUserId,
        message,
      })
      await tb_broadcastRecipients.updateOne(
        { id: recipient.id },
        {
          $set: {
            status: 'SENT',
            sentAt: new Date(),
            lastError: null,
            claimToken: null,
            lockedAt: null,
          },
        },
      )
      consecutiveFailures = 0
    } catch (error) {
      const errorMessage = (error instanceof Error ? error.message : 'Falha ao enviar DM.').slice(0, 500)
      await tb_broadcastRecipients.updateOne(
        { id: recipient.id },
        {
          $set: {
            status: 'FAILED',
            lastError: errorMessage,
            claimToken: null,
            lockedAt: null,
          },
        },
      )
      if (consumedNow) await refundMonthlyAction(campaign.userId).catch(() => undefined)
      consecutiveFailures += 1

      if (isTokenError(error)) {
        await tb_socialAccounts
          .updateOne(
            { id: account.id },
            { $set: { healthStatus: 'needs_reconnect', lastError: errorMessage, lastCheckedAt: new Date() } },
          )
          .catch(() => undefined)
        stopReason = 'token-error'
        break
      }
      // Muitas falhas seguidas (ex.: bloqueio temporário da Meta): pausa o
      // restante em vez de insistir e piorar a situação.
      if (consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT) {
        stopReason = 'too-many-failures'
        break
      }
    }

    if (env.BROADCAST_SEND_DELAY_MS > 0) await sleep(env.BROADCAST_SEND_DELAY_MS)
  }

  if (stopReason && stopReason !== 'campaign-stopped') {
    await pauseBroadcastCampaign(campaign.id, stopReason, job.generation)
  }

  const counts = await refreshBroadcastCounts(campaign.id)
  const after = await tb_broadcasts.findOne({ id: campaign.id }).lean()
  if (after && after.status === 'SENDING' && after.generation === job.generation) {
    if (counts.pendingCount === 0) {
      await tb_broadcasts.updateOne(
        { id: campaign.id, status: 'SENDING', generation: job.generation },
        {
          $set: {
            status: 'COMPLETED',
            completedAt: new Date(),
            nextBatchAt: null,
            lastError: null,
          },
        },
      )
    } else {
      const nextAt = await nextPendingBroadcastJobAt(campaign.id, job.generation)
      await tb_broadcasts.updateOne(
        { id: campaign.id, status: 'SENDING', generation: job.generation },
        { $set: { nextBatchAt: nextAt, lastBatchAt: new Date() } },
      )
    }
  }

  await markJobDone(job, stopReason)
}

export interface BroadcastQueueCycleResult {
  claimed: number
  processed: number
  failed: number
}

/** Executa um ciclo: reserva jobs vencidos e processa em FIFO. */
export async function processBroadcastQueueBatch(
  limit = JOBS_PER_CYCLE,
): Promise<BroadcastQueueCycleResult> {
  const jobs = await claimBroadcastJobs(limit)
  const result: BroadcastQueueCycleResult = { claimed: jobs.length, processed: 0, failed: 0 }
  for (const job of jobs) {
    try {
      await processBroadcastJob(job)
      result.processed += 1
    } catch (error) {
      const message = (error instanceof Error ? error.message : 'Erro desconhecido').slice(0, 500)
      result.failed += 1
      const claimedFilter = {
        id: job.id,
        status: 'PROCESSING' as const,
        claimToken: job.claimToken,
      }
      if (job.attempts >= Math.max(1, job.maxAttempts || env.BROADCAST_MAX_ATTEMPTS)) {
        await tb_broadcastQueue.updateOne(claimedFilter, {
          $set: { status: 'FAILED', lastError: message, claimToken: null, lockedAt: null },
        })
        await pauseBroadcastCampaign(job.campaignId, 'batch-failed', job.generation).catch(
          () => undefined,
        )
      } else {
        await tb_broadcastQueue.updateOne(claimedFilter, {
          $set: {
            status: 'PENDING',
            lastError: message,
            claimToken: null,
            lockedAt: null,
            nextRunAt: new Date(Date.now() + job.attempts * RETRY_BASE_MS),
          },
        })
      }
    }
  }
  return result
}

let workerRunning = false
let shuttingDown = false

/** Loop contínuo do worker de disparos (mesmo padrão do worker da fila FIFO). */
export async function runBroadcastQueueLoop(): Promise<void> {
  let cycleCount = 0
  while (!shuttingDown) {
    try {
      if (cycleCount % 12 === 0) await recoverStuckBroadcastJobs()
      cycleCount += 1
      const result = await processBroadcastQueueBatch()
      if (result.claimed === 0) {
        await sleep(IDLE_DELAY_MS)
      } else {
        await sleep(200)
      }
    } catch (error) {
      console.error('[disparos] erro no ciclo da fila:', error)
      await sleep(IDLE_DELAY_MS)
    }
  }
}

export function startBroadcastQueueWorker(): () => void {
  if (workerRunning) return stopBroadcastQueueWorker
  workerRunning = true
  shuttingDown = false
  void runBroadcastQueueLoop().finally(() => {
    workerRunning = false
  })
  return stopBroadcastQueueWorker
}

export function stopBroadcastQueueWorker(): void {
  shuttingDown = true
  workerRunning = false
}
