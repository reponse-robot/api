import type { Request, Response } from 'express'
import { env, isProduction } from '../../config/env.ts'
import tb_broadcasts, {
  type BroadcastStatus,
  type IBroadcastCampaign,
} from '../../domains/schemas/tb_broadcasts.ts'
import tb_broadcastRecipients from '../../domains/schemas/tb_broadcastRecipients.ts'
import tb_broadcastQueue from '../../domains/schemas/tb_broadcastQueue.ts'
import tb_socialAccounts, {
  type ISocialAccount,
} from '../../domains/schemas/tb_socialAccounts.ts'
import { authUserId, sendData, sendError, str } from '../../helpers/http.ts'
import { isValidSpintax } from '../../helpers/spintax.ts'
import { safeEqual } from '../../helpers/crypto.ts'
import {
  enqueueBroadcastJobs,
  pauseBroadcastCampaign,
  refreshBroadcastCounts,
} from './broadcastService.ts'
import { findEligibleBroadcastContacts } from './broadcastAudience.ts'
import {
  processBroadcastQueueBatch,
  recoverStuckBroadcastJobs,
} from './broadcastQueueWorker.ts'

const MAX_MESSAGE_LENGTH = 1000
const ALLOWED_PLATFORMS = new Set(['INSTAGRAM', 'FACEBOOK'])

function parseName(value: unknown): { value: string; error: string | null } {
  const name = str(value)
  if (name.length < 2) return { value: name, error: 'Informe um nome para a campanha (mínimo 2 caracteres).' }
  if (name.length > 80) return { value: name, error: 'O nome da campanha pode ter até 80 caracteres.' }
  return { value: name, error: null }
}

function parseMessageText(value: unknown): { value: string; error: string | null } {
  const raw = typeof value === 'string' ? value : ''
  const messageText = raw.trim()
  if (!messageText) return { value: messageText, error: 'Escreva a mensagem que será enviada na DM.' }
  if (messageText.length > MAX_MESSAGE_LENGTH) {
    return { value: messageText, error: `A mensagem pode ter até ${MAX_MESSAGE_LENGTH} caracteres.` }
  }
  if (!isValidSpintax(messageText)) {
    return { value: messageText, error: 'Há chaves desbalanceadas na mensagem. Exemplo válido: {Oi|Olá}!' }
  }
  return { value: messageText, error: null }
}

async function loadOwnedAccount(
  userId: string,
  accountId: string,
): Promise<{ account: ISocialAccount | null; error: string | null }> {
  if (!accountId) return { account: null, error: 'Selecione uma conta conectada.' }
  const account = (await tb_socialAccounts
    .findOne({ id: accountId, userId })
    .lean()) as unknown as ISocialAccount | null
  if (!account) return { account: null, error: 'Conta social não encontrada.' }
  if (!ALLOWED_PLATFORMS.has(account.platform)) {
    return { account: null, error: 'Disparos em lote estão disponíveis apenas para Instagram e Facebook.' }
  }
  return { account, error: null }
}

function validateMessageForSend(messageText: string): string | null {
  const parsed = parseMessageText(messageText)
  return parsed.error
}

async function markCampaignCanceled(campaign: IBroadcastCampaign, now: Date): Promise<IBroadcastCampaign | null> {
  const updated = await tb_broadcasts
    .findOneAndUpdate(
      { id: campaign.id, status: campaign.status, generation: campaign.generation },
      {
        $set: {
          status: 'CANCELED',
          nextBatchAt: null,
          completedAt: now,
          lastError: null,
        },
        $inc: { generation: 1 },
      },
      { new: true },
    )
    .lean()
  if (!updated) return null
  await tb_broadcastQueue.deleteMany({ campaignId: campaign.id, status: 'PENDING' })
  await tb_broadcastRecipients.updateMany(
    { campaignId: campaign.id, status: { $in: ['PENDING', 'PROCESSING'] } },
    { $set: { status: 'SKIPPED', claimToken: null, lockedAt: null } },
  )
  await refreshBroadcastCounts(campaign.id)
  return updated
}

export default class BroadcastController {
  static async list(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const campaigns = await tb_broadcasts.find({ userId }).sort({ createdAt: -1 }).limit(100).lean()
    return sendData(res, campaigns)
  }

  /** Prévia da audiência elegível (contatos que já interagiram com a conta). */
  static async audience(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const accountId = str(req.query['socialAccountId'])
    const { account, error } = await loadOwnedAccount(userId, accountId)
    if (!account) return sendError(res, 400, error ?? 'Conta social inválida.')

    const contacts = await findEligibleBroadcastContacts(userId, account)
    return sendData(res, {
      socialAccountId: account.id,
      total: Math.min(contacts.length, env.BROADCAST_MAX_RECIPIENTS),
      eligible: contacts.length,
      limit: env.BROADCAST_MAX_RECIPIENTS,
      source: 'interactions',
      batchSize: env.BROADCAST_BATCH_SIZE,
      intervalMinutes: env.BROADCAST_INTERVAL_MINUTES,
    })
  }

  static async create(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const name = parseName(req.body['name'])
    if (name.error) return sendError(res, 400, name.error)
    const message = parseMessageText(req.body['messageText'])
    if (message.error) return sendError(res, 400, message.error)

    const { account, error } = await loadOwnedAccount(userId, str(req.body['socialAccountId']))
    if (!account) return sendError(res, 400, error ?? 'Conta social inválida.')

    const contacts = await findEligibleBroadcastContacts(userId, account)
    if (contacts.length > env.BROADCAST_MAX_RECIPIENTS) {
      return sendError(
        res,
        400,
        `Esta conta tem ${contacts.length} contatos elegíveis, acima do limite de ${env.BROADCAST_MAX_RECIPIENTS} por campanha.`,
        { code: 'BROADCAST_TOO_MANY_RECIPIENTS', eligible: contacts.length, limit: env.BROADCAST_MAX_RECIPIENTS },
      )
    }

    const created = await tb_broadcasts.create({
      userId,
      socialAccountId: account.id,
      name: name.value,
      messageText: message.value,
      status: 'DRAFT',
      batchSize: env.BROADCAST_BATCH_SIZE,
      intervalMinutes: env.BROADCAST_INTERVAL_MINUTES,
      generation: 0,
      totalRecipients: contacts.length,
      pendingCount: contacts.length,
      sentCount: 0,
      failedCount: 0,
      skippedCount: 0,
    })

    if (contacts.length > 0) {
      try {
        await tb_broadcastRecipients.insertMany(
          contacts.map((contact, index) => ({
            campaignId: created.id,
            userId,
            socialAccountId: account.id,
            externalUserId: contact.externalUserId,
            position: index + 1,
            status: 'PENDING',
          })),
          { ordered: false },
        )
      } catch (insertError) {
        // Duplicidade não deve acontecer (contatos já deduplicados), mas se
        // acontecer mantemos apenas os inseridos e recalculamos os contadores.
        if ((insertError as { code?: number }).code !== 11000) {
          await Promise.all([
            tb_broadcasts.deleteOne({ id: created.id }),
            tb_broadcastRecipients.deleteMany({ campaignId: created.id }),
          ])
          throw insertError
        }
        await refreshBroadcastCounts(created.id)
      }
    }

    const fresh = await tb_broadcasts.findOne({ id: created.id }).lean()
    return sendData(res, fresh, 201)
  }

  /** Edita nome/mensagem apenas enquanto rascunho (não altera a audiência). */
  static async update(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const campaignId = str(req.params['broadcastId'])

    const campaign = await tb_broadcasts.findOne({ id: campaignId, userId }).lean()
    if (!campaign) return sendError(res, 404, 'Campanha de disparo não encontrada.')
    if (campaign.status !== 'DRAFT') {
      return sendError(res, 400, 'Só é possível editar uma campanha enquanto ela é rascunho.', {
        code: 'BROADCAST_NOT_DRAFT',
      })
    }

    const patch: Record<string, unknown> = {}
    if ('name' in req.body) {
      const name = parseName(req.body['name'])
      if (name.error) return sendError(res, 400, name.error)
      patch['name'] = name.value
    }
    if ('messageText' in req.body) {
      const message = parseMessageText(req.body['messageText'])
      if (message.error) return sendError(res, 400, message.error)
      patch['messageText'] = message.value
    }
    if (Object.keys(patch).length === 0) return sendError(res, 400, 'Nada para atualizar.')

    const updated = await tb_broadcasts
      .findOneAndUpdate({ id: campaignId, userId, status: 'DRAFT' }, { $set: patch }, { new: true })
      .lean()
    return sendData(res, updated)
  }

  /** Inicia (ou retoma) uma campanha: enfileira lotes FIFO escalonados. */
  static async start(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const campaignId = str(req.params['broadcastId'])

    const campaign = await tb_broadcasts.findOne({ id: campaignId, userId }).lean()
    if (!campaign) return sendError(res, 404, 'Campanha de disparo não encontrada.')
    if (campaign.status !== 'DRAFT' && campaign.status !== 'PAUSED') {
      return sendError(res, 400, 'Esta campanha não pode ser iniciada no estado atual.', {
        code: 'BROADCAST_NOT_STARTABLE',
        status: campaign.status,
      })
    }
    const messageError = validateMessageForSend(campaign.messageText)
    if (messageError) return sendError(res, 400, messageError)

    const { account, error } = await loadOwnedAccount(userId, campaign.socialAccountId)
    if (!account) return sendError(res, 400, error ?? 'Conta social inválida.')
    if (!account.isActive) {
      return sendError(res, 400, 'A conta social desta campanha está inativa. Reative-a antes de disparar.', {
        code: 'BROADCAST_ACCOUNT_INACTIVE',
      })
    }

    const pending = await tb_broadcastRecipients
      .find({ campaignId: campaign.id, status: 'PENDING' })
      .sort({ position: 1, createdAt: 1 })
      .select({ id: 1 })
      .lean()
    if (pending.length === 0) {
      await refreshBroadcastCounts(campaign.id)
      return sendError(
        res,
        400,
        'Não há contatos elegíveis pendentes. O público são contatos que já comentaram/interagiram com a conta.',
        { code: 'BROADCAST_NO_RECIPIENTS' },
      )
    }

    const running = await tb_broadcasts
      .findOne({ socialAccountId: campaign.socialAccountId, status: 'SENDING', id: { $ne: campaign.id } })
      .select({ id: 1, name: 1 })
      .lean()
    if (running) {
      return sendError(
        res,
        409,
        'Já existe um disparo em andamento para esta conta. Aguarde concluir ou pause o outro antes de iniciar este.',
        { code: 'BROADCAST_ALREADY_RUNNING', campaignId: running.id },
      )
    }

    const now = new Date()
    const nextGeneration = campaign.generation + 1
    const claimed = await tb_broadcasts
      .findOneAndUpdate(
        {
          id: campaign.id,
          userId,
          status: campaign.status,
          generation: campaign.generation,
        },
        {
          $set: {
            status: 'SENDING',
            generation: nextGeneration,
            nextBatchAt: now,
            startedAt: campaign.startedAt ?? now,
            completedAt: null,
            lastError: null,
          },
        },
        { new: true },
      )
      .lean()
    if (!claimed) {
      return sendError(res, 409, 'A campanha foi alterada por outra operação. Atualize e tente novamente.', {
        code: 'BROADCAST_STATE_CHANGED',
      })
    }

    // Remove jobs antigos (de pausas/cancelamentos anteriores) e enfileira os
    // novos lotes já com o ritmo de 100 contatos a cada 15 minutos.
    await tb_broadcastQueue.deleteMany({ campaignId: campaign.id, status: 'PENDING' })
    const enqueued = await enqueueBroadcastJobs({
      campaign: claimed,
      recipientIds: pending.map((recipient) => recipient.id),
      startAt: now,
    })
    if (enqueued.jobs === 0) {
      await pauseBroadcastCampaign(campaign.id, 'enqueue-failed', nextGeneration)
      return sendError(res, 500, 'Não foi possível agendar os lotes do disparo. Tente novamente.')
    }

    const fresh = await tb_broadcasts.findOne({ id: campaign.id }).lean()
    return sendData(res, fresh)
  }

  static async pause(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const campaignId = str(req.params['broadcastId'])
    const campaign = await tb_broadcasts.findOne({ id: campaignId, userId }).lean()
    if (!campaign) return sendError(res, 404, 'Campanha de disparo não encontrada.')
    if (campaign.status !== 'SENDING') {
      return sendError(res, 400, 'Só é possível pausar uma campanha em andamento.', {
        code: 'BROADCAST_NOT_SENDING',
      })
    }
    const paused = await pauseBroadcastCampaign(campaign.id, null)
    if (!paused) {
      return sendError(res, 409, 'A campanha foi alterada por outra operação. Atualize e tente novamente.', {
        code: 'BROADCAST_STATE_CHANGED',
      })
    }
    const fresh = await tb_broadcasts.findOne({ id: campaign.id }).lean()
    return sendData(res, fresh)
  }

  static async cancel(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const campaignId = str(req.params['broadcastId'])
    const campaign = await tb_broadcasts.findOne({ id: campaignId, userId }).lean()
    if (!campaign) return sendError(res, 404, 'Campanha de disparo não encontrada.')
    if (campaign.status === 'SENDING') {
      return sendError(res, 409, 'Pause o disparo antes de cancelar.', {
        code: 'BROADCAST_PAUSE_BEFORE_CANCEL',
      })
    }
    if (campaign.status !== 'DRAFT' && campaign.status !== 'PAUSED') {
      return sendError(res, 400, 'Esta campanha já foi encerrada e não pode ser cancelada.', {
        code: 'BROADCAST_NOT_CANCELABLE',
      })
    }
    const canceled = await markCampaignCanceled(campaign, new Date())
    if (!canceled) {
      return sendError(res, 409, 'A campanha foi alterada por outra operação. Atualize e tente novamente.', {
        code: 'BROADCAST_STATE_CHANGED',
      })
    }
    const fresh = await tb_broadcasts.findOne({ id: campaign.id }).lean()
    return sendData(res, fresh)
  }

  static async remove(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const campaignId = str(req.params['broadcastId'])
    const campaign = await tb_broadcasts.findOne({ id: campaignId, userId }).lean()
    if (!campaign) return sendError(res, 404, 'Campanha de disparo não encontrada.')
    if (campaign.status !== 'DRAFT' && campaign.status !== 'CANCELED') {
      return sendError(res, 400, 'Só é possível excluir campanhas em rascunho ou canceladas.', {
        code: 'BROADCAST_NOT_DELETABLE',
      })
    }
    await Promise.all([
      tb_broadcastRecipients.deleteMany({ campaignId: campaign.id }),
      tb_broadcastQueue.deleteMany({ campaignId: campaign.id }),
      tb_broadcasts.deleteOne({ id: campaign.id, userId }),
    ])
    return sendData(res, { id: campaign.id, removed: true })
  }

  /** Disparo manual da fila por cron externo (mesmo modelo de /queue/cron). */
  static async cron(req: Request, res: Response): Promise<Response> {
    if (!cronAuthorized(req)) return sendError(res, 401, 'Rotina não autorizada.')
    await recoverStuckBroadcastJobs()
    const result = await processBroadcastQueueBatch(5)
    return sendData(res, result)
  }
}

function secretMatches(provided: string, expected: string): boolean {
  if (!provided || !expected) return false
  return safeEqual(provided, expected)
}

function cronAuthorized(req: Request): boolean {
  if (!env.CRON_SECRET && !env.PAYMENT_WEBHOOK_SECRET) return !isProduction
  const bearer = str(req.headers['authorization']).replace(/^Bearer\s+/i, '')
  const header = str(req.headers['x-webhook-secret'])
  const bodySecret = str((req.body as Record<string, unknown> | undefined)?.['secret'])
  return (
    (Boolean(env.CRON_SECRET) && secretMatches(bearer, env.CRON_SECRET)) ||
    (Boolean(env.PAYMENT_WEBHOOK_SECRET) && secretMatches(header, env.PAYMENT_WEBHOOK_SECRET)) ||
    (Boolean(env.PAYMENT_WEBHOOK_SECRET) && secretMatches(bodySecret, env.PAYMENT_WEBHOOK_SECRET))
  )
}

export type { BroadcastStatus }
