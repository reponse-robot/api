import express from 'express'
import ExportController from './exportController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.use(authMiddleware)

router.get('/capabilities', asyncHandler(ExportController.capabilities))
router.get('/all', requirePlanResource('exportData'), asyncHandler(ExportController.all))

export default router
