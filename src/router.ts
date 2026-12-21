import express from 'express'
import AuthRouter from './modules/auth/authRouter.ts'
import UserRouter from './modules/users/userRouter.ts'
import CatalogRouter from './modules/catalog/catalogRouter.ts'
import OrderRouter from './modules/orders/orderRouter.ts'
import ExportRouter from './modules/export/exportRouter.ts'
import CaktoAdminRouter from './modules/payments/cakto/caktoAdminRouter.ts'
import MetaWebhookRouter from './modules/webhooks/metaWebhookRouter.ts'
import PlanRouter from './modules/plans/planRouter.ts'
import NotificationRouter from './modules/notifications/notificationRouter.ts'
import SocialAccountRouter from './modules/socialAccounts/socialAccountRouter.ts'
import AutomationRouter from './modules/automations/automationRouter.ts'
import ShortLinkRouter from './modules/shortLinks/shortLinkRouter.ts'
import ActivityRouter from './modules/activity/activityRouter.ts'
import DashboardRouter from './modules/dashboard/dashboardRouter.ts'
import QueueRouter from './modules/queue/queueRouter.ts'
import BroadcastRouter from './modules/broadcasts/broadcastRouter.ts'
import ShortLinkController from './modules/shortLinks/shortLinkController.ts'
import { asyncHandler } from './helpers/http.ts'

const router = express.Router()

router.get('/health', (_req, res) => {
  res.json({ success: true, data: { status: 'ok', service: 'DMGo API' } })
})

router.use('/auth', AuthRouter)
router.use('/users', UserRouter)
// Webhook da Meta no padrão <modulo>/webhooks/<provider>:
// /api/v1/social-accounts/webhooks/meta. Montado ANTES de /social-accounts
// (que usa authMiddleware em todas as rotas).
router.use('/social-accounts/webhooks/meta', MetaWebhookRouter)
router.use('/social-accounts', SocialAccountRouter)
router.use('/automations', AutomationRouter)
router.use('/links', ShortLinkRouter)
router.use('/activity', ActivityRouter)
router.use('/dashboard', DashboardRouter)
router.use('/queue', QueueRouter)
router.use('/broadcasts', BroadcastRouter)
router.use('/catalog', CatalogRouter)
router.use('/orders', OrderRouter)
router.use('/plan', PlanRouter)
router.use('/export', ExportRouter)
router.use('/notifications', NotificationRouter)
// Admin Cakto: /api/v1/payments/cakto/* (authMiddleware + requireAdmin).
// O webhook público POST /api/v1/payments/webhooks/cakto é montado em server.ts
// ANTES do express.json() (corpo cru + limiter dedicado).
router.use('/payments/cakto', CaktoAdminRouter)

// Redirecionamento público dos links curtos (também montado na raiz em server.ts).
router.get('/r/:slug', asyncHandler(ShortLinkController.redirect))

export default router
