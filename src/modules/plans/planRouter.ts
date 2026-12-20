import express from 'express'
import crypto from 'node:crypto'
import type { Request, Response } from 'express'
import { authMiddleware, requireAdmin } from '../../middleware/auth.middleware.ts'
import { asyncHandler, authUserId, sendData, sendError, str } from '../../helpers/http.ts'
import { env, isProduction } from '../../config/env.ts'
import { getPlanAccess } from './planAccessService.ts'
import { PLAN_RESOURCE_LABELS } from '../../constants/planAccess.ts'
import { expireOverdueSubscriptions } from './subscriptionExpirationService.ts'

const router = express.Router()

function secretMatches(provided: string): boolean {
  if (!provided || !env.PAYMENT_WEBHOOK_SECRET) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(env.PAYMENT_WEBHOOK_SECRET)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** Catálogo de recursos (rótulos) usado pelo painel administrativo. */
router.get('/resources', (_req: Request, res: Response) => {
  return sendData(res, PLAN_RESOURCE_LABELS)
})

/** Rotina diária (ou disparo manual do admin) de validade das assinaturas. */
router.post(
  '/expire',
  authMiddleware,
  requireAdmin,
  asyncHandler(async (_req: Request, res: Response) => {
    return sendData(res, await expireOverdueSubscriptions())
  }),
)

/** Disparo por cron externo (Vercel Cron etc.), autenticado pelo segredo. */
router.post(
  '/expire-cron',
  asyncHandler(async (req: Request, res: Response) => {
    if (!env.PAYMENT_WEBHOOK_SECRET) {
      if (isProduction) {
        return sendError(res, 503, 'Rotina de expiração não configurada.')
      }
    } else {
      const header = str(req.headers['x-webhook-secret'])
      const body = str((req.body as Record<string, unknown> | undefined)?.['secret'])
      if (!secretMatches(header) && !secretMatches(body)) {
        return sendError(res, 401, 'Rotina não autorizada.')
      }
    }
    return sendData(res, await expireOverdueSubscriptions())
  }),
)

/** Acesso efetivo do usuário logado, lido do banco. */
router.get(
  '/access',
  authMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const access = await getPlanAccess(userId)
    return sendData(res, {
      ...access,
      labels: PLAN_RESOURCE_LABELS,
    })
  }),
)

export default router
