import express from 'express'
import type { Request, Response } from 'express'
import { authMiddleware, requireAdmin } from '../../middleware/auth.middleware.ts'
import { asyncHandler, num, sendData, sendError, str } from '../../helpers/http.ts'
import { env, isProduction } from '../../config/env.ts'
import { safeEqual } from '../../helpers/crypto.ts'
import {
  getQueueStats,
  isQueueWorkerRunning,
  processQueueBatch,
  recoverStuckJobs,
  type QueueCycleResult,
} from './queueWorker.ts'
import {
  isCommentPollerRunning,
  pollNewComments,
  type CommentPollSummary,
} from './commentPoller.ts'

const router = express.Router()

async function runBatches(batchCount: number): Promise<{ recovered: number; cycles: QueueCycleResult[] }> {
  const recovered = await recoverStuckJobs()
  const cycles: QueueCycleResult[] = []
  for (let index = 0; index < batchCount; index += 1) {
    const result = await processQueueBatch()
    cycles.push(result)
    if (result.claimed === 0) break
  }
  return { recovered, cycles }
}

/** Serviço contínuo (VPS) já está buscando comentários e drenando a fila. */
function continuousServiceRunning(): boolean {
  return isQueueWorkerRunning() || isCommentPollerRunning()
}

async function runPollAndQueue(input: {
  batchCount: number
}): Promise<{ poll: CommentPollSummary; recovered: number; cycles: QueueCycleResult[] }> {
  const poll = await pollNewComments()
  const queue = await runBatches(input.batchCount)
  return { poll, ...queue }
}

function cronAuthorized(req: Request): boolean {
  if (!env.CRON_SECRET && !env.PAYMENT_WEBHOOK_SECRET) return !isProduction
  const bearer = str(req.headers['authorization']).replace(/^Bearer\s+/i, '')
  const header = str(req.headers['x-webhook-secret'])
  const bodySecret = str((req.body as Record<string, unknown> | undefined)?.['secret'])
  return (
    (Boolean(env.CRON_SECRET) && safeEqual(bearer, env.CRON_SECRET)) ||
    (Boolean(env.PAYMENT_WEBHOOK_SECRET) && safeEqual(header, env.PAYMENT_WEBHOOK_SECRET)) ||
    (Boolean(env.PAYMENT_WEBHOOK_SECRET) && safeEqual(bodySecret, env.PAYMENT_WEBHOOK_SECRET))
  )
}

/** Monitoramento da fila FIFO (painel admin). */
router.get(
  '/stats',
  authMiddleware,
  requireAdmin,
  asyncHandler(async (_req: Request, res: Response) => {
    return sendData(res, await getQueueStats())
  }),
)

/** Processa lotes manualmente pelo painel (útil em serverless). */
router.post(
  '/run',
  authMiddleware,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const requested = num((req.body as Record<string, unknown> | undefined)?.['batches'])
    const batchCount = Number.isFinite(requested) ? Math.min(10, Math.max(1, Math.floor(requested))) : 1
    return sendData(res, await runBatches(batchCount))
  }),
)

/**
 * Busca comentários novos via Graph API e processa a fila (admin, manual).
 * Diferente do cron, pode ser acionado mesmo com o serviço contínuo ativo.
 */
router.post(
  '/poll',
  authMiddleware,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const requested = num((req.body as Record<string, unknown> | undefined)?.['batches'])
    const batchCount = Number.isFinite(requested) ? Math.min(10, Math.max(1, Math.floor(requested))) : 5
    return sendData(res, await runPollAndQueue({ batchCount }))
  }),
)

/**
 * Disparo por cron externo (Vercel Cron) autenticado por segredo.
 * Faz o polling de comentários (fallback) e drena a fila FIFO. Se o serviço
 * contínuo (processo fixo/VPS) já estiver rodando nesta instância, não sobe
 * outra busca de mensagens — o loop interno já cuida de polling e fila.
 */
async function cronHandler(req: Request, res: Response): Promise<Response> {
  if (!cronAuthorized(req)) return sendError(res, 401, 'Rotina não autorizada.')
  if (continuousServiceRunning()) {
    return sendData(res, {
      skipped: true,
      reason: 'SERVICE_ALREADY_RUNNING',
      poll: null,
      recovered: 0,
      cycles: [],
    })
  }
  return sendData(res, await runPollAndQueue({ batchCount: 5 }))
}

router.post(
  '/cron',
  asyncHandler(async (req: Request, res: Response) => {
    return cronHandler(req, res)
  }),
)
router.get(
  '/cron',
  asyncHandler(async (req: Request, res: Response) => {
    return cronHandler(req, res)
  }),
)

export default router
