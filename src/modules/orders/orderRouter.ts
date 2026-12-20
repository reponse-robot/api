import express from 'express'
import OrderController from './orderController.ts'
import { authMiddleware, requireAdmin } from '../../middleware/auth.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()
const admin = [authMiddleware, requireAdmin]

router.get('/', authMiddleware, asyncHandler(OrderController.listMine))
router.post('/', authMiddleware, requirePlanResource('store'), asyncHandler(OrderController.create))
router.patch(
  '/:orderId/cancel',
  authMiddleware,
  requirePlanResource('store'),
  asyncHandler(OrderController.cancel),
)

router.get('/admin/all', ...admin, asyncHandler(OrderController.listAll))
router.patch('/:orderId/status', ...admin, asyncHandler(OrderController.updateStatus))

export default router
