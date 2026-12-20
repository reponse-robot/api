import express from 'express'
import crypto from 'node:crypto'
import type { Request, Response } from 'express'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { asyncHandler, authUserId, sendData, sendError, str } from '../../helpers/http.ts'
import { env, isProduction } from '../../config/env.ts'
import { computeWeeklySummary, runWeeklyDigest, sendWeeklySummaryToUser } from './weeklySummaryService.ts'

const router = express.Router()

function secretMatches(provided: string, expected: string): boolean {
  if (!provided || !expected) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function cronAuthorized(req: Request): 'ok' | 'unauthorized' | 'unconfigured' {
  const bearer = str(req.headers['authorization']).replace(/^Bearer\s+/i, '')
  if (env.CRON_SECRET && secretMatches(bearer, env.CRON_SECRET)) return 'ok'

  if (env.PAYMENT_WEBHOOK_SECRET) {
    const header = str(req.headers['x-webhook-secret'])
    const bodySecret = str((req.body as Record<string, unknown> | undefined)?.['secret'])
    if (
      secretMatches(header, env.PAYMENT_WEBHOOK_SECRET) ||
      secretMatches(bodySecret, env.PAYMENT_WEBHOOK_SECRET)
    ) {
      return 'ok'
    }
    return 'unauthorized'
  }

  if (env.CRON_SECRET) return 'unauthorized'
  return isProduction ? 'unconfigured' : 'ok'
}

async function handleWeeklyCron(req: Request, res: Response): Promise<Response> {
  const auth = cronAuthorized(req)
  if (auth === 'unconfigured') return sendError(res, 503, 'Rotina de resumo não configurada.')
  if (auth === 'unauthorized') return sendError(res, 401, 'Rotina não autorizada.')
  return sendData(res, await runWeeklyDigest())
}

/**
 * Cron externo (Vercel Cron / GitHub Actions): envia o resumo semanal para
 * quem ativou. Aceita GET (Vercel Cron) e POST. Idempotente por usuário/semana.
 */
router.get('/weekly-cron', asyncHandler(handleWeeklyCron))
router.post('/weekly-cron', asyncHandler(handleWeeklyCron))

/** Prévia do resumo semanal (usada no painel). */
router.get(
  '/weekly-summary',
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    return sendData(res, await computeWeeklySummary(userId))
  }),
)

/** Envia o resumo semanal agora para o próprio e-mail (teste/opt-in). */
router.post(
  '/weekly-summary',
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const result = await sendWeeklySummaryToUser(userId, new Date(), { force: true })
    return sendData(res, result)
  }),
)

export default router
