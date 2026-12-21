import express from 'express'
import DashboardController from './dashboardController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { requireActivePlan, requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.use(authMiddleware)

router.get('/summary', requireActivePlan(), asyncHandler(DashboardController.summary))
router.get('/analytics', requirePlanResource('analytics'), asyncHandler(DashboardController.analytics))

export default router
