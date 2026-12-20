import express from 'express'
import CatalogController from './catalogController.ts'
import { authMiddleware, optionalAuth, requireAdmin } from '../../middleware/auth.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()
const admin = [authMiddleware, requireAdmin]

// Planos são públicos; o conteúdo da loja exige o recurso `store`.
router.get('/plans', optionalAuth, asyncHandler(CatalogController.listPlans))
router.get(
  '/products',
  authMiddleware,
  requirePlanResource('store'),
  asyncHandler(CatalogController.listProducts),
)
router.get(
  '/products/:slug',
  authMiddleware,
  requirePlanResource('store'),
  asyncHandler(CatalogController.getProduct),
)

router.post('/plans', ...admin, asyncHandler(CatalogController.createPlan))
router.put('/plans/:planId', ...admin, asyncHandler(CatalogController.updatePlan))
router.delete('/plans/:planId', ...admin, asyncHandler(CatalogController.removePlan))

router.post('/products', ...admin, asyncHandler(CatalogController.createProduct))
router.put('/products/:productId', ...admin, asyncHandler(CatalogController.updateProduct))
router.delete('/products/:productId', ...admin, asyncHandler(CatalogController.removeProduct))

export default router
