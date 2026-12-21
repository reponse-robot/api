import express from 'express'
import BroadcastController from './broadcastController.ts'
import { authMiddleware } from '../../middleware/auth.middleware.ts'
import { requirePlanResource } from '../plans/planAccessService.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

// Cron externo (Vercel Cron / script): mesma autenticação por segredo da fila FIFO.
// Fica antes de authMiddleware/requirePlanResource porque não tem sessão de usuário.
router.post('/cron', asyncHandler(BroadcastController.cron))

router.use(authMiddleware)
// Disparos em lote são recurso dos planos Pro e Agência (admin passa sempre).
router.use(requirePlanResource('broadcasts'))

router.get('/', asyncHandler(BroadcastController.list))
router.get('/audience', asyncHandler(BroadcastController.audience))
router.post('/', asyncHandler(BroadcastController.create))
router.put('/:broadcastId', asyncHandler(BroadcastController.update))
router.post('/:broadcastId/start', asyncHandler(BroadcastController.start))
router.post('/:broadcastId/pause', asyncHandler(BroadcastController.pause))
router.post('/:broadcastId/cancel', asyncHandler(BroadcastController.cancel))
router.delete('/:broadcastId', asyncHandler(BroadcastController.remove))

export default router
