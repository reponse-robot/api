import express from 'express'
import CaktoController from './caktoController.ts'
import { authMiddleware, requireAdmin } from '../../../middleware/auth.middleware.ts'
import { asyncHandler } from '../../../helpers/http.ts'

// Rotas ADMIN da integração Cakto, montadas em /api/v1/payments/cakto.
// O webhook público (POST /api/v1/payments/webhooks/cakto) é montado em
// server.ts ANTES do express.json() para receber o corpo CRU.
const router = express.Router()
const admin = [authMiddleware, requireAdmin]

router.get('/status', ...admin, asyncHandler(CaktoController.getStatus))
router.post('/process', ...admin, asyncHandler(CaktoController.processPending))

router.get('/events', ...admin, asyncHandler(CaktoController.listEvents))
router.post('/events/delete', ...admin, asyncHandler(CaktoController.deleteEvents))
router.get('/events/:id', ...admin, asyncHandler(CaktoController.getEvent))
router.post('/events/:id/retry', ...admin, asyncHandler(CaktoController.retryEvent))
router.delete('/events/:id', ...admin, asyncHandler(CaktoController.deleteEvent))

router.get('/mappings', ...admin, asyncHandler(CaktoController.listMappings))
router.post('/mappings', ...admin, asyncHandler(CaktoController.createMapping))
router.put('/mappings/:id', ...admin, asyncHandler(CaktoController.updateMapping))
router.delete('/mappings/:id', ...admin, asyncHandler(CaktoController.deleteMapping))

export default router
