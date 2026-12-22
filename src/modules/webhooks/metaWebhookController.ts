import type { Request, Response } from 'express'
import { env, isProduction } from '../../config/env.ts'
import { sendData, sendError, str } from '../../helpers/http.ts'
import { safeEqual } from '../../helpers/crypto.ts'
import { verifyMetaSignature } from '../../helpers/signature.ts'
import tb_webhookQueue from '../../domains/schemas/tb_webhookQueue.ts'
import tb_socialAccounts from '../../domains/schemas/tb_socialAccounts.ts'
import type { SocialPlatform } from '../../domains/schemas/tb_socialAccounts.ts'
import { payloadPostId } from '../queue/fairScheduling.ts'

interface MetaChange {
  field?: string
  value?: Record<string, unknown>
}

interface MetaEntry {
  id?: string
  changes?: MetaChange[]
}

interface MetaPayload {
  object?: string
  entry?: MetaEntry[]
}

const ACCEPTED_FIELDS = new Set(['comments', 'feed', 'mentions'])

function isDuplicateOnlyError(error: unknown): boolean {
  const mongoError = error as { code?: number; writeErrors?: Array<{ code?: number }> }
  if (mongoError.code === 11000) return true
  return (
    Array.isArray(mongoError.writeErrors) &&
    mongoError.writeErrors.length > 0 &&
    mongoError.writeErrors.every((writeError) => writeError.code === 11000)
  )
}

export default class MetaWebhookController {
  /** Verificação inicial do webhook pela Meta (hub.challenge). */
  static verify(req: Request, res: Response): void {
    const mode = str(req.query['hub.mode'])
    const token = str(req.query['hub.verify_token'])
    const challenge = str(req.query['hub.challenge'])

    if (mode === 'subscribe' && env.META_WEBHOOK_VERIFY_TOKEN && safeEqual(token, env.META_WEBHOOK_VERIFY_TOKEN)) {
      res.status(200).type('text/plain').send(challenge)
      return
    }
    sendError(res, 403, 'Token de verificação inválido.')
  }

  /** Recebe eventos da Meta e enfileira na WebhookQueue (idempotente). */
  static async receive(req: Request, res: Response): Promise<Response> {
    if (!env.META_APP_SECRET) {
      if (isProduction) {
        return sendError(res, 503, 'Webhook da Meta não configurado.')
      }
    } else {
      const signature = str(req.headers['x-hub-signature-256'])
      if (!verifyMetaSignature(req.rawBody, signature, env.META_APP_SECRET)) {
        return sendError(res, 401, 'Assinatura inválida.')
      }
    }

    const payload = (req.body ?? {}) as MetaPayload
    if (payload.object !== 'instagram' && payload.object !== 'page') {
      // Eventos de outros objetos são aceitos e ignorados (a Meta exige 200).
      return sendData(res, { received: true, ignored: true })
    }

    const platform: SocialPlatform = payload.object === 'instagram' ? 'INSTAGRAM' : 'FACEBOOK'
    const now = new Date()
    const events: Array<Record<string, unknown>> = []
    const accountIds = new Set<string>()

    for (const entry of payload.entry ?? []) {
      const accountExternalId = str(entry.id)
      if (!accountExternalId) continue
      accountIds.add(accountExternalId)

      for (const change of entry.changes ?? []) {
        if (!change.field || !ACCEPTED_FIELDS.has(change.field)) continue
        const value = change.value
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue

        // Só comentários novos: `verb: remove/edited` apagaria a interação;
        // itens de feed que não são comentário (curtidas, posts) são ignorados.
        const verb = str(value['verb']).toLowerCase()
        if (verb && verb !== 'add') continue
        const item = str(value['item']).toLowerCase()
        if (item && item !== 'comment') continue

        // Em `feed` (Facebook) o id do comentário vem em `comment_id`; em
        // `comments`/`mentions` (Instagram) o id do evento é o do comentário.
        // Menções sem comentário (ex.: menção na legenda) não têm o que responder.
        const eventId = str(value['comment_id']) || str(value['id'])
        if (!eventId) continue
        if (change.field === 'mentions' && !str(value['comment_id'])) continue
        events.push({
          platform,
          accountExternalId,
          userId: null,
          socialAccountId: null,
          postExternalId: payloadPostId(value),
          externalEventId: `${platform}:${eventId}`,
          payload: value,
          status: 'PENDING',
          attempts: 0,
          maxAttempts: env.QUEUE_MAX_ATTEMPTS,
          nextRunAt: now,
          claimToken: null,
          lockedAt: null,
          lastError: null,
          expiresAt: null,
        })
      }
    }

    const accounts =
      accountIds.size > 0
        ? await tb_socialAccounts
            .find({ platform, externalId: { $in: [...accountIds] } })
            .select({ id: 1, userId: 1, externalId: 1 })
            .lean()
        : []

    if (events.length > 0) {
      const accountByExternalId = new Map(
        accounts.map((account) => [account.externalId, account]),
      )
      for (const event of events) {
        const account = accountByExternalId.get(str(event['accountExternalId']))
        if (account) {
          event['userId'] = account.userId
          event['socialAccountId'] = account.id
        }
      }
      try {
        await tb_webhookQueue.insertMany(events, { ordered: false })
      } catch (error) {
        if (!isDuplicateOnlyError(error)) throw error
      }
    }

    if (accounts.length > 0) {
      await tb_socialAccounts.updateMany(
        { platform, externalId: { $in: [...accountIds] } },
        { $set: { lastWebhookAt: now } },
      )
    }

    return sendData(res, { received: true, queued: events.length })
  }
}
