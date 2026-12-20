import express from 'express'
import AuthRouter from './modules/auth/authRouter.ts'
import UserRouter from './modules/users/userRouter.ts'
import CatalogRouter from './modules/catalog/catalogRouter.ts'
import OrderRouter from './modules/orders/orderRouter.ts'
import ExportRouter from './modules/export/exportRouter.ts'
import PaymentWebhookRouter from './modules/webhooks/paymentWebhookRouter.ts'
import MetaWebhookRouter from './modules/webhooks/metaWebhookRouter.ts'
import PlanRouter from './modules/plans/planRouter.ts'
import NotificationRouter from './modules/notifications/notificationRouter.ts'
import SocialAccountRouter from './modules/socialAccounts/socialAccountRouter.ts'
import AutomationRouter from './modules/automations/automationRouter.ts'
import ShortLinkRouter from './modules/shortLinks/shortLinkRouter.ts'
import ActivityRouter from './modules/activity/activityRouter.ts'
import DashboardRouter from './modules/dashboard/dashboardRouter.ts'
import QueueRouter from './modules/queue/queueRouter.ts'
import ShortLinkController from './modules/shortLinks/shortLinkController.ts'
import { asyncHandler } from './helpers/http.ts'

const router = express.Router()

router.get('/health', (_req, res) => {
  res.json({ success: true, data: { status: 'ok', service: 'Comentou API' } })
})

router.use('/auth', AuthRouter)
router.use('/users', UserRouter)
// Webhook da Meta no padrão do monorepo (../automatize/api): /<modulo>/webhooks/meta.
// Montado ANTES de /social-accounts (que usa authMiddleware em todas as rotas).
// O alias legado /webhooks/meta continua abaixo por compatibilidade.
router.use('/social-accounts/webhooks/meta', MetaWebhookRouter)
router.use('/social-accounts', SocialAccountRouter)
router.use('/automations', AutomationRouter)
router.use('/links', ShortLinkRouter)
router.use('/activity', ActivityRouter)
router.use('/dashboard', DashboardRouter)
router.use('/queue', QueueRouter)
router.use('/catalog', CatalogRouter)
router.use('/orders', OrderRouter)
router.use('/plan', PlanRouter)
router.use('/export', ExportRouter)
router.use('/notifications', NotificationRouter)
router.use('/webhooks/payments', PaymentWebhookRouter)
router.use('/webhooks/meta', MetaWebhookRouter)

// Redirecionamento público dos links curtos (também montado na raiz em server.ts).
router.get('/r/:slug', asyncHandler(ShortLinkController.redirect))

export default router
