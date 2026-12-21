import express from 'express'
import SocialAccountController from './socialAccountController.ts'
import SocialAccountOAuthController from './socialAccountOAuthController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { rateLimit } from '../../middleware/rateLimit.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

// Callback público: a Meta redireciona o navegador do usuário sem header
// Authorization. A segurança vem do state assinado (HMAC + expiração), do
// cookie HttpOnly de nonce (vínculo com o navegador) e da troca do `code` no
// servidor; nenhum token trafega pelo navegador.
router.get(
  '/oauth/callback',
  rateLimit({ name: 'oauth-callback', windowMs: 60_000, max: 60 }),
  asyncHandler(SocialAccountOAuthController.callback),
)

router.use(authMiddleware)
router.use(requirePlanResource('socialAccounts'))

router.get('/oauth/status', SocialAccountOAuthController.status)
router.post(
  '/oauth/start',
  rateLimit({ name: 'oauth-start', windowMs: 60_000, max: 20, userScoped: true }),
  asyncHandler(SocialAccountOAuthController.start),
)
router.get(
  '/oauth/session/:sessionId',
  rateLimit({ name: 'oauth-session', windowMs: 60_000, max: 60, userScoped: true }),
  asyncHandler(SocialAccountOAuthController.session),
)
router.post(
  '/oauth/session/:sessionId/complete',
  rateLimit({ name: 'oauth-complete', windowMs: 60_000, max: 60, userScoped: true }),
  asyncHandler(SocialAccountOAuthController.complete),
)
router.delete('/oauth/session/:sessionId', asyncHandler(SocialAccountOAuthController.cancel))

router.get('/', asyncHandler(SocialAccountController.list))
router.post('/', asyncHandler(SocialAccountController.create))
router.get('/:accountId/posts', asyncHandler(SocialAccountController.posts))
router.post('/:accountId/resolve-post', asyncHandler(SocialAccountController.resolvePost))
router.put('/:accountId', asyncHandler(SocialAccountController.update))
router.post('/:accountId/health-check', asyncHandler(SocialAccountController.healthCheck))
router.post('/:accountId/subscribe-webhook', asyncHandler(SocialAccountController.subscribeWebhook))
router.delete('/:accountId', asyncHandler(SocialAccountController.remove))

export default router
