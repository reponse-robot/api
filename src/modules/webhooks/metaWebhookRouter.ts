import express from 'express'
import MetaWebhookController from './metaWebhookController.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.get('/', MetaWebhookController.verify)
router.post('/', asyncHandler(MetaWebhookController.receive))

export default router
