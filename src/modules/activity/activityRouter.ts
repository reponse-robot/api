import express from 'express'
import ActivityController from './activityController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.use(authMiddleware)
router.use(requirePlanResource('automations'))
router.get('/', asyncHandler(ActivityController.list))

export default router
