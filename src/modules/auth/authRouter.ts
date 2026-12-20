import express from 'express'
import AuthController from './authController.ts'
import { asyncHandler } from '../../helpers/http.ts'
import { rateLimit } from '../../middleware/rateLimit.middleware.ts'

const router = express.Router()

const MINUTE = 60_000

const registerLimit = rateLimit({ name: 'register', windowMs: 60 * MINUTE, max: 20 })
const loginLimit = rateLimit({ name: 'login', windowMs: 15 * MINUTE, max: 20, emailField: 'email' })
const verifyLimit = rateLimit({ name: 'verify-email', windowMs: 15 * MINUTE, max: 30 })
const resendLimit = rateLimit({ name: 'resend-verification', windowMs: 15 * MINUTE, max: 5, emailField: 'email' })
const forgotLimit = rateLimit({ name: 'forgot-password', windowMs: 15 * MINUTE, max: 5, emailField: 'email' })
const resetLimit = rateLimit({ name: 'reset-password', windowMs: 15 * MINUTE, max: 15 })

router.post('/register', registerLimit, asyncHandler(AuthController.register))
router.post('/login', loginLimit, asyncHandler(AuthController.login))
router.post('/verify-email', verifyLimit, asyncHandler(AuthController.verifyEmail))
router.post('/resend-verification', resendLimit, asyncHandler(AuthController.resendVerification))
router.post('/forgot-password', forgotLimit, asyncHandler(AuthController.forgotPassword))
router.post('/reset-password', resetLimit, asyncHandler(AuthController.resetPassword))

export default router
