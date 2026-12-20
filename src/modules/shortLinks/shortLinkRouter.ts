import express from 'express'
import ShortLinkController from './shortLinkController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.use(authMiddleware)
router.use(requirePlanResource('shortLinks'))

router.get('/', asyncHandler(ShortLinkController.list))
router.post('/', asyncHandler(ShortLinkController.create))
router.put('/:linkId', asyncHandler(ShortLinkController.update))
router.delete('/:linkId', asyncHandler(ShortLinkController.remove))
router.get('/:linkId/clicks', asyncHandler(ShortLinkController.clicks))

export default router
