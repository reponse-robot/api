import './config/env.ts'
import express from 'express'
import type { ErrorRequestHandler, Request, Response } from 'express'
import cors from 'cors'
import { corsOriginCallback } from './config/cors.ts'
import { env, isProduction, CAKTO_WEBHOOK_PATH } from './config/env.ts'
import { connectDB } from './providers/mongoose.ts'
import router from './router.ts'
import { migratePlanCatalog } from './modules/catalog/catalogSeed.ts'
import { migrateUserTypes } from './modules/users/userMigration.ts'
import { ensureDefaultCaktoMappings } from './modules/payments/cakto/caktoDefaultMappings.ts'
import { expireOverdueSubscriptions } from './modules/plans/subscriptionExpirationService.ts'
import { clearExpiredEmailVerificationTokens } from './modules/auth/authService.ts'
import { startQueueWorker, stopQueueWorker } from './modules/queue/queueWorker.ts'
import { startCommentPoller, stopCommentPoller } from './modules/queue/commentPoller.ts'
import {
  startBroadcastQueueWorker,
  stopBroadcastQueueWorker,
} from './modules/broadcasts/broadcastQueueWorker.ts'
import ShortLinkController from './modules/shortLinks/shortLinkController.ts'
import { asyncHandler } from './helpers/http.ts'
import { rateLimit } from './middleware/rateLimit.middleware.ts'
import CaktoController from './modules/payments/cakto/caktoController.ts'
import CaktoProcessor from './modules/payments/cakto/caktoProcessor.ts'
import { purgeExpiredCaktoEvents } from './modules/payments/cakto/caktoRetention.ts'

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
// reverso (nginx). Configurável por TRUST_PROXY (padrão 1 salto).
app.set('trust proxy', env.TRUST_PROXY)
// `credentials: true` é necessário para o cookie HttpOnly de nonce do OAuth da
// Meta (POST /social-accounts/oauth/start cross-origin com credentials include).
app.use(cors({ origin: corsOriginCallback, credentials: true }))

// Webhook Cakto — HMAC sobre o CORPO CRU: `express.raw` (sem parse), limiter
// DEDICADO e montado ANTES do express.json()/limiter global. A rota é pública
// e fail-closed (sem CAKTO_WEBHOOK_SECRET responde 503).
const caktoWebhookLimiter = rateLimit({
  name: 'cakto-webhook',
  windowMs: 60 * 1000,
  max: 1000,
})
const ensureDbForWebhook = asyncHandler(async (_req, _res, next) => {
  await connectDB()
  await migratePlanCatalog()
  await migrateUserTypes()
  await ensureDefaultCaktoMappings()
  next()
})
app.post(
  CAKTO_WEBHOOK_PATH,
  caktoWebhookLimiter,
  express.raw({ type: () => true, limit: '256kb' }),
  ensureDbForWebhook,
  asyncHandler(CaktoController.receive),
)
app.get(CAKTO_WEBHOOK_PATH, CaktoController.health)

// Guarda o corpo bruto para validar a assinatura x-hub-signature-256 da Meta.
app.use(
  express.json({
    limit: '2mb',
    verify: (req, _res, buffer) => {
      ;(req as Request).rawBody = Buffer.from(buffer)
    },
  }),
)

// Garante a conexão e as migrações antes de entrar nas rotas.
app.use(async (_req, _res, next) => {
  try {
    await connectDB()
    await migratePlanCatalog()
    await migrateUserTypes()
    await ensureDefaultCaktoMappings()
    next()
  } catch (error) {
    next(error)
  }
})

app.use('/api/v1', router)

// Links curtos rastreados: https://<SHORT_DOMAIN>/r/:slug
app.get('/r/:slug', asyncHandler(ShortLinkController.redirect))

app.get('/health', (_req: Request, res: Response) => {
  res.json({ success: true, data: { status: 'ok', service: 'DMGo API' } })
})

app.use((_req: Request, res: Response) => {
  res.status(404).json({ success: false, message: 'Rota não encontrada.' })
})

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof SyntaxError) {
    res.status(400).json({ success: false, message: 'JSON inválido.' })
    return
  }

  if (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    (error as { type?: unknown }).type === 'entity.too.large'
  ) {
    res.status(413).json({ success: false, message: 'Payload muito grande.' })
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

// Compatibilidade com execução sem processo contínuo (produção = VPS Oracle Cloud).
const isServerless = Boolean(process.env['VERCEL'])

if (!isServerless) {
  connectDB()
    .then(async () => {
      await migratePlanCatalog()
      await migrateUserTypes()
      await ensureDefaultCaktoMappings()
      // Verificação de validade no boot + uma vez por dia (dev/servidor fixo).
      void expireOverdueSubscriptions().catch((error) => {
        console.error('[assinaturas] falha na verificação inicial:', error)
      })
      void clearExpiredEmailVerificationTokens().catch((error) => {
        console.error('[confirmação] falha na limpeza inicial:', error)
      })
      void purgeExpiredCaktoEvents().catch((error) => {
        console.error('[Cakto] falha no expurgo inicial de logs:', error)
      })
      // Retoma eventos Cakto que ficaram RECEIVED (ex.: queda no boot anterior).
      void CaktoProcessor.sweep(100).catch((error) => {
        console.error('[Cakto] falha no sweep inicial:', error)
      })
      const day = 24 * 60 * 60 * 1000
      setInterval(() => {
        void expireOverdueSubscriptions().catch((error) => {
          console.error('[assinaturas] falha na verificação diária:', error)
        })
        void clearExpiredEmailVerificationTokens().catch((error) => {
          console.error('[confirmação] falha na limpeza diária:', error)
        })
        void purgeExpiredCaktoEvents().catch((error) => {
          console.error('[Cakto] falha no expurgo diário de logs:', error)
        })
      }, day)
      // Sweep dos eventos Cakto pendentes a cada 15 minutos (servidor fixo).
      const caktoSweep = setInterval(() => {
        void CaktoProcessor.sweep(100).catch((error) => {
          console.error('[Cakto] falha no sweep periódico:', error)
        })
      }, 15 * 60 * 1000)
      caktoSweep.unref?.()

      // Worker FIFO em MongoDB (lotes de 100) no processo contínuo da VPS.
      if (env.QUEUE_WORKER_ENABLED) {
        startQueueWorker()
        // Worker dos disparos em lote: mesma fila MongoDB/FIFO, lotes de 100
        // destinatários a cada 15 minutos (jobs agendados por nextRunAt).
        startBroadcastQueueWorker()
        // Fallback de comentários (Graph API) enquanto o webhook da Meta não
        // entrega eventos reais. O cron /queue/cron não duplica este loop.
        if (env.COMMENT_POLL_ENABLED) startCommentPoller()
        console.log('[fila] worker FIFO iniciado (lotes de ' + env.QUEUE_BATCH_SIZE + ').')
      }

      app.listen(env.PORT, () => {
        console.log(`🚀 DMGo API em http://localhost:${env.PORT}/api/v1`)
        const publicBase = env.PUBLIC_API_URL
        console.log(`[Meta] OAuth callback: ${env.META_OAUTH_REDIRECT_URI || '(não configurado)'}`)
        console.log(
          `[Meta] Webhook: ${publicBase ? `${publicBase}${env.META_WEBHOOK_PATH}` : `${env.META_WEBHOOK_PATH} (defina PUBLIC_API_URL)`}`,
        )
        const caktoUrl =
          env.CAKTO_WEBHOOK_URL ||
          (publicBase ? `${publicBase}${CAKTO_WEBHOOK_PATH}` : null)
        if (env.CAKTO_WEBHOOK_SECRET) {
          console.log(
            `[Cakto] Webhook: ${caktoUrl ?? `${CAKTO_WEBHOOK_PATH} (defina PUBLIC_API_URL ou CAKTO_WEBHOOK_URL)`}`,
          )
        } else {
          console.warn('[Cakto] CAKTO_WEBHOOK_SECRET ausente — o webhook responderá 503')
        }
      })
    })
    .catch((error) => {
      console.error('[boot] falha na inicialização da API:', error)
      process.exit(1)
    })

  const shutdown = () => {
    stopQueueWorker()
    stopCommentPoller()
    stopBroadcastQueueWorker()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

export default app
