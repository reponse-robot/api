import express from 'express'
import AutomationController from './automationController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.use(authMiddleware)
router.use(requirePlanResource('automations'))

router.get('/', asyncHandler(AutomationController.list))
router.post('/', asyncHandler(AutomationController.create))
router.put('/:automationId', asyncHandler(AutomationController.update))
router.post('/:automationId/duplicate', asyncHandler(AutomationController.duplicate))
router.patch('/:automationId/toggle', asyncHandler(AutomationController.toggle))
router.delete('/:automationId', asyncHandler(AutomationController.remove))

export default router
