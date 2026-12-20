import './config/env.ts'
import express from 'express'
import type { ErrorRequestHandler, Request, Response } from 'express'
import cors from 'cors'
import { corsOriginCallback } from './config/cors.ts'
import { env, isProduction } from './config/env.ts'
import { connectDB } from './providers/mongoose.ts'
import router from './router.ts'
import { migratePlanCatalog } from './modules/catalog/catalogSeed.ts'
import { migrateUserTypes } from './modules/users/userMigration.ts'
import { expireOverdueSubscriptions } from './modules/plans/subscriptionExpirationService.ts'
import { clearExpiredEmailVerificationTokens } from './modules/auth/authService.ts'
import { startQueueWorker, stopQueueWorker } from './modules/queue/queueWorker.ts'
import ShortLinkController from './modules/shortLinks/shortLinkController.ts'
import { asyncHandler } from './helpers/http.ts'

const app = express()

// Um FRONT_URL trocado em produção manda os links de e-mail para localhost,
// quebrando confirmação de conta e redefinição de senha sem erro visível.
if (isProduction && /(^|:\/\/)(localhost|127\.0\.0\.1)(:|\/|$)/.test(env.APP_URL)) {
  console.warn(
    '[config] FRONT_URL/APP_URL aponta para localhost em produção: os links de e-mail vão para o endereço errado.',
  )
}

app.disable('x-powered-by')
// Necessário para req.ip (rate limit) refletir o cliente real atrás do proxy
// da Vercel/reverso. Configurável por TRUST_PROXY (padrão 1 salto).
app.set('trust proxy', env.TRUST_PROXY)
// `credentials: true` é necessário para o cookie HttpOnly de nonce do OAuth da
// Meta (POST /social-accounts/oauth/start cross-origin com credentials include).
app.use(cors({ origin: corsOriginCallback, credentials: true }))

// Guarda o corpo bruto para validar a assinatura x-hub-signature-256 da Meta.
app.use(
  express.json({
    limit: '2mb',
    verify: (req, _res, buffer) => {
      ;(req as Request).rawBody = Buffer.from(buffer)
    },
  }),
)

// Garante a conexão (inclusive em ambiente serverless, onde cada invocação é nova).
app.use(async (_req, _res, next) => {
  try {
    await connectDB()
    await migratePlanCatalog()
    await migrateUserTypes()
    next()
  } catch (error) {
    next(error)
  }
})

app.use('/api/v1', router)

// Links curtos rastreados: https://<SHORT_DOMAIN>/r/:slug
app.get('/r/:slug', asyncHandler(ShortLinkController.redirect))

app.get('/health', (_req: Request, res: Response) => {
  res.json({ success: true, data: { status: 'ok', service: 'Comentou API' } })
})

app.use((_req: Request, res: Response) => {
  res.status(404).json({ success: false, message: 'Rota não encontrada.' })
})

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof SyntaxError) {
    res.status(400).json({ success: false, message: 'JSON inválido.' })
    return
  }

  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
    res.status(409).json({ success: false, message: 'Registro duplicado.' })
    return
  }

  console.error(error)
  res.status(500).json({ success: false, message: 'Tivemos um problema momentâneo. Tente novamente em instantes.' })
}

app.use(errorHandler)

const isServerless = Boolean(process.env['VERCEL'])

if (!isServerless) {
  connectDB()
    .then(async () => {
      await migratePlanCatalog()
      await migrateUserTypes()
      // Verificação de validade no boot + uma vez por dia (dev/servidor fixo).
      void expireOverdueSubscriptions().catch((error) => {
        console.error('[assinaturas] falha na verificação inicial:', error)
      })
      void clearExpiredEmailVerificationTokens().catch((error) => {
        console.error('[confirmação] falha na limpeza inicial:', error)
      })
      const day = 24 * 60 * 60 * 1000
      setInterval(() => {
        void expireOverdueSubscriptions().catch((error) => {
          console.error('[assinaturas] falha na verificação diária:', error)
        })
        void clearExpiredEmailVerificationTokens().catch((error) => {
          console.error('[confirmação] falha na limpeza diária:', error)
        })
      }, day)

      // Worker FIFO em MongoDB (lotes de 100). Em serverless, use /queue/cron.
      if (env.QUEUE_WORKER_ENABLED) {
        startQueueWorker()
        console.log('[fila] worker FIFO iniciado (lotes de ' + env.QUEUE_BATCH_SIZE + ').')
      }

      app.listen(env.PORT, () => {
        console.log(`🚀 Comentou API em http://localhost:${env.PORT}/api/v1`)
        const metaBase = env.PUBLIC_API_URL
        console.log(`[Meta] OAuth callback: ${env.META_REDIRECT_URI || '(não configurado)'}`)
        console.log(
          `[Meta] Webhook: ${metaBase ? `${metaBase}${env.META_WEBHOOK_PATH}` : `${env.META_WEBHOOK_PATH} (defina PUBLIC_API_URL)`}`,
        )
      })
    })
    .catch(() => {
      process.exit(1)
    })

  const shutdown = () => {
    stopQueueWorker()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

export default app
