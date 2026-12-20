import express from 'express'
import SocialAccountController from './socialAccountController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.use(authMiddleware)
router.use(requirePlanResource('socialAccounts'))

router.get('/', asyncHandler(SocialAccountController.list))
router.post('/', asyncHandler(SocialAccountController.create))
router.put('/:accountId', asyncHandler(SocialAccountController.update))
router.post('/:accountId/health-check', asyncHandler(SocialAccountController.healthCheck))
router.delete('/:accountId', asyncHandler(SocialAccountController.remove))

export default router
