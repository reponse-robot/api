import express from 'express'
import PaymentWebhookController from './paymentWebhookController.ts'
import { authMiddleware, requireAdmin } from '../../middleware/auth.middleware.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.post('/:provider', asyncHandler(PaymentWebhookController.receive))

router.get(
  '/events',
  authMiddleware,
  requireAdmin,
  asyncHandler(PaymentWebhookController.listEvents),
)

export default router
