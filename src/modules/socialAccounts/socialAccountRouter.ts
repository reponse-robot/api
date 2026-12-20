import express from 'express'
import SocialAccountController from './socialAccountController.ts'
import SocialAccountOAuthController from './socialAccountOAuthController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { rateLimit } from '../../middleware/rateLimit.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

// Callback público: a Meta redireciona o navegador do usuário sem header
// Authorization. A segurança vem do state assinado (HMAC + expiração) e da
// troca do `code` no servidor; nenhum token trafega pelo navegador.
router.get('/oauth/callback', asyncHandler(SocialAccountOAuthController.callback))

router.use(authMiddleware)
router.use(requirePlanResource('socialAccounts'))

router.get('/oauth/status', SocialAccountOAuthController.status)
router.post(
  '/oauth/start',
  rateLimit({ name: 'oauth-start', windowMs: 60_000, max: 20 }),
  asyncHandler(SocialAccountOAuthController.start),
)
router.get('/oauth/session/:sessionId', asyncHandler(SocialAccountOAuthController.session))
router.post('/oauth/session/:sessionId/complete', asyncHandler(SocialAccountOAuthController.complete))
router.delete('/oauth/session/:sessionId', asyncHandler(SocialAccountOAuthController.cancel))

router.get('/', asyncHandler(SocialAccountController.list))
router.post('/', asyncHandler(SocialAccountController.create))
router.put('/:accountId', asyncHandler(SocialAccountController.update))
router.post('/:accountId/health-check', asyncHandler(SocialAccountController.healthCheck))
router.delete('/:accountId', asyncHandler(SocialAccountController.remove))

export default router
