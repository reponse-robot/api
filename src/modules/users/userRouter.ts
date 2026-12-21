import express from 'express'
import UserController from './userController.ts'
import { authMiddleware, requireAdmin } from '../../middleware/auth.middleware.ts'
import { asyncHandler } from '../../helpers/http.ts'

const router = express.Router()

router.use(authMiddleware)

router.get('/me', asyncHandler(UserController.me))
router.put('/me', asyncHandler(UserController.updateMe))
router.put('/me/password', asyncHandler(UserController.updatePassword))
router.put('/me/preferences', asyncHandler(UserController.updatePreferences))
router.get('/me/privacy', asyncHandler(UserController.privacySummary))
router.get('/me/data', asyncHandler(UserController.myData))
router.delete('/me', asyncHandler(UserController.deleteMe))

router.get('/', requireAdmin, asyncHandler(UserController.listAll))
router.post('/', requireAdmin, asyncHandler(UserController.create))
router.put('/:userId', requireAdmin, asyncHandler(UserController.update))
router.patch('/:userId/password', requireAdmin, asyncHandler(UserController.setPassword))
router.patch('/:userId/type', requireAdmin, asyncHandler(UserController.setType))
router.patch('/:userId/plan', requireAdmin, asyncHandler(UserController.setPlan))
router.patch('/:userId/status', requireAdmin, asyncHandler(UserController.setStatus))

export default router
