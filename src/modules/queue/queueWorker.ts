import crypto from 'node:crypto'
import { env } from '../../config/env.ts'
import tb_webhookQueue, { type IWebhookQueue } from '../../domains/schemas/tb_webhookQueue.ts'
import tb_socialAccounts, { type ISocialAccount } from '../../domains/schemas/tb_socialAccounts.ts'
import tb_automationRules, { type IAutomationRule } from '../../domains/schemas/tb_automationRules.ts'
import tb_shortLinks from '../../domains/schemas/tb_shortLinks.ts'
import tb_interactionLogs, {
  type IInteractionLog,
  type InteractionStatus,
} from '../../domains/schemas/tb_interactionLogs.ts'
import {
  consumeMonthlyAction,
  getPlanAccess,
  hasActivePlanAccess,
  refundMonthlyAction,
} from '../plans/planAccessService.ts'
import { renderTemplate } from '../../helpers/spintax.ts'
import {
  isTokenError,
  replyToComment,
  sendDirectMessage,
  type MetaAccountToken,
} from '../../providers/metaGraph.ts'
import { orderFairBatch, payloadPostId } from './fairScheduling.ts'

const BATCH_SIZE = env.QUEUE_BATCH_SIZE
const IDLE_DELAY_MS = env.QUEUE_IDLE_MS
const CYCLE_DELAY_MS = env.QUEUE_CYCLE_MS
const MAX_ATTEMPTS = env.QUEUE_MAX_ATTEMPTS
const LOCK_TIMEOUT_MS = env.QUEUE_LOCK_TIMEOUT_MS
const RETRY_BASE_MS = 30_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

interface CommentPayload {
  id?: string
  comment_id?: string
  text?: string
  message?: string
  from?: { id?: string; username?: string; name?: string }
  media?: { id?: string }
  post_id?: string
  [key: string]: unknown
}

async function recordInteractionLog(input: {
  userId: string
  automationId: string
  socialAccountId: string
  platform: 'INSTAGRAM' | 'FACEBOOK' | 'TIKTOK'
  externalEventId: string
  externalUserId: string
  externalPostId: string | null
  externalCommentId: string | null
  commentText: string | null
  replySent?: string | null
  dmSent?: string | null
  status: InteractionStatus
  error?: string | null
  rawContext?: Record<string, unknown> | null
}): Promise<void> {
  await tb_interactionLogs
    .updateOne(
      { externalEventId: input.externalEventId },
      {
        $set: {
          userId: input.userId,
          automationId: input.automationId,
          socialAccountId: input.socialAccountId,
          platform: input.platform,
          externalUserId: input.externalUserId,
          externalPostId: input.externalPostId,
          externalCommentId: input.externalCommentId,
          commentText: input.commentText,
          replySent: input.replySent ?? null,
          dmSent: input.dmSent ?? null,
          status: input.status,
          error: input.error ?? null,
          rawContext: input.rawContext ?? null,
        },
        $setOnInsert: { externalEventId: input.externalEventId },
      },
      { upsert: true },
    )
    .catch((error: unknown) => {
      if ((error as { code?: number }).code !== 11000) throw error
    })
}

/**
 * Reserva um lote justo usando um `claimToken` único. Os itens são ordenados
 * em rodízio por usuário e, dentro de cada usuário, por post (FIFO dentro de
 * cada post), para que um lote grande de um usuário/post não bloqueie os
 * demais. O `updateMany` condicionado a `PENDING` evita que dois workers
 * processem o mesmo item; o retorno preserva a ordem do rodízio.
 */
export async function claimBatch(limit = BATCH_SIZE): Promise<IWebhookQueue[]> {
  const now = new Date()
  const maxResults = Math.max(1, Math.floor(limit))
  // Pool maior que o lote para o rodízio enxergar vários usuários/posts sem
  // carregar a fila inteira em memória.
  const poolLimit = Math.max(maxResults * 20, 1000)
  const candidates = (await tb_webhookQueue
    .find({ status: 'PENDING', nextRunAt: { $lte: now } })
    .sort({ createdAt: 1, _id: 1 })
    .limit(poolLimit)
    .select({
      _id: 1,
      platform: 1,
      accountExternalId: 1,
      userId: 1,
      socialAccountId: 1,
      postExternalId: 1,
      payload: 1,
      createdAt: 1,
    })
    .lean()) as unknown as Array<{
    _id: IWebhookQueue['_id']
    platform: string
    accountExternalId: string
    userId: string | null
    socialAccountId: string | null
    postExternalId: string | null
    payload: Record<string, unknown>
    createdAt: Date
  }>

  if (candidates.length === 0) return []

  // Itens legados (ou webhooks antigos) podem não ter `userId`: descobre a
  // conta uma única vez para não perder o rodízio por usuário.
  const missing = candidates.filter((candidate) => !candidate.userId)
  if (missing.length > 0) {
    const keys = [...new Set(missing.map((candidate) => `${candidate.platform}:${candidate.accountExternalId}`))]
    const accountIds = [...new Set(missing.map((candidate) => candidate.accountExternalId))]
    const accounts = await tb_socialAccounts
      .find({ externalId: { $in: accountIds } })
      .select({ id: 1, userId: 1, platform: 1, externalId: 1 })
      .lean()
    const accountByKey = new Map(
      accounts.map((account) => [
        `${account.platform}:${account.externalId}`,
        { userId: account.userId, socialAccountId: account.id },
      ]),
    )
    for (const candidate of missing) {
      const key = `${candidate.platform}:${candidate.accountExternalId}`
      if (!keys.includes(key)) continue
      const account = accountByKey.get(key)
      if (account) {
        candidate.userId = account.userId
        candidate.socialAccountId = candidate.socialAccountId ?? account.socialAccountId
      }
    }
  }

  const ordered = orderFairBatch(
    candidates.map((candidate) => ({
      ...candidate,
      userId: candidate.userId ?? `account:${candidate.accountExternalId}`,
      postId:
        candidate.postExternalId ??
        payloadPostId(candidate.payload) ??
        `account:${candidate.accountExternalId}`,
      createdAt: candidate.createdAt instanceof Date ? candidate.createdAt.getTime() : new Date(candidate.createdAt).getTime(),
    })),
    maxResults,
  )
  if (ordered.length === 0) return []

  const ids = ordered.map((candidate) => candidate._id)
  const claimToken = crypto.randomUUID()

  await tb_webhookQueue.updateMany(
    { _id: { $in: ids }, status: 'PENDING', nextRunAt: { $lte: now } },
    {
      $set: { status: 'PROCESSING', claimToken, lockedAt: now },
      $inc: { attempts: 1 },
    },
  )

  const claimed = await tb_webhookQueue.find({ claimToken, status: 'PROCESSING' })
  const orderIndex = new Map(ids.map((id, index) => [String(id), index]))
  return claimed.sort(
    (a, b) => (orderIndex.get(String(a._id)) ?? 0) - (orderIndex.get(String(b._id)) ?? 0),
  )
}

/** Devolve para PENDING itens presos em PROCESSING há mais de 5 minutos. */
export async function recoverStuckJobs(now = new Date()): Promise<number> {
  const threshold = new Date(now.getTime() - LOCK_TIMEOUT_MS)
  const result = await tb_webhookQueue.updateMany(
    { status: 'PROCESSING', lockedAt: { $lt: threshold } },
    { $set: { status: 'PENDING', claimToken: null, lockedAt: null } },
  )
  return result.modifiedCount
}

async function processSingleItem(item: IWebhookQueue): Promise<void> {
  const value = (item.payload ?? {}) as CommentPayload
  const rawEventId = String(value.id ?? value.comment_id ?? '').trim()
  const senderId = value.from?.id ? String(value.from.id) : ''
  if (!rawEventId || !senderId) return

  const commentId = value.comment_id ? String(value.comment_id) : rawEventId
  const text = String(value.text ?? value.message ?? '')
  const textLower = text.toLowerCase()
  const senderName = value.from?.username ?? value.from?.name ?? 'tudo bem'
  const postId = value.media?.id ?? value.post_id ?? null

  const account = (await tb_socialAccounts
    .findOne({ platform: item.platform, externalId: item.accountExternalId, isActive: true })
    .lean()) as ISocialAccount | null

  // Evento pode chegar antes de a conta ser cadastrada/sincronizada: falha e
  // tenta de novo com backoff em vez de descartar silenciosamente.
  if (!account) {
    throw new Error('Conta social não encontrada ou inativa para este evento.')
  }

  const existingLog = (await tb_interactionLogs
    .findOne({ externalEventId: item.externalEventId })
    .lean()) as IInteractionLog | null
  if (existingLog?.status === 'SENT') return

  // Loop guard: nunca responder a si mesmo (comentário/DM da própria conta).
  const businessIds = [account.externalId, String(account.metadata?.['instagramBusinessId'] ?? '')]
  if (businessIds.includes(senderId)) return

  const rules = (await tb_automationRules
    .find({
      socialAccountId: account.id,
      isActive: true,
      $or: [{ postExternalId: postId }, { postExternalId: null }],
    })
    .sort({ createdAt: 1 })
    .lean()) as unknown as IAutomationRule[]

  // Regra específica do post tem prioridade sobre a regra geral.
  const ordered = [...rules].sort((a, b) => Number(Boolean(b.postExternalId)) - Number(Boolean(a.postExternalId)))

  const matchedRule = ordered.find((rule) => {
    if (rule.triggerType === 'COMMENT_ANY') return true
    if (rule.triggerType === 'COMMENT_KEYWORD') {
      return rule.keywords.some((keyword) => {
        const normalized = keyword.trim().toLowerCase()
        return normalized.length > 0 && textLower.includes(normalized)
      })
    }
    return false
  })

  if (!matchedRule) return

  const baseLog = {
    userId: account.userId,
    automationId: matchedRule.id,
    socialAccountId: account.id,
    platform: item.platform,
    externalEventId: item.externalEventId,
    externalUserId: senderId,
    externalPostId: postId,
    externalCommentId: commentId,
    commentText: text || null,
  }

  // Cooldown: não responde a mesma pessoa pela mesma automação dentro da janela.
  const cooldownMinutes = Math.max(0, matchedRule.cooldownMinutes ?? 0)
  if (cooldownMinutes > 0) {
    const cooldownSince = new Date(Date.now() - cooldownMinutes * 60 * 1000)
    const recent = await tb_interactionLogs
      .findOne({
        automationId: matchedRule.id,
        externalUserId: senderId,
        status: 'SENT',
        createdAt: { $gte: cooldownSince },
      })
      .select({ _id: 1 })
      .lean()

    if (recent) {
      await recordInteractionLog({ ...baseLog, status: 'SKIPPED_COOLDOWN' })
      return
    }
  }

  // Plano vencido/expirado (Gift ou assinatura) bloqueia TODOS os recursos:
  // nenhuma automação responde e as regras são desligadas (reativação manual
  // após renovar). Admin nunca é bloqueado. A checagem fica só para eventos
  // que casaram uma regra (fora do loop guard/cooldown) para não consultar o
  // plano a cada comentário irrelevante.
  const access = await getPlanAccess(account.userId)
  if (!access.isAdmin && !hasActivePlanAccess(access)) {
    await tb_automationRules.updateMany(
      { userId: account.userId, isActive: true },
      { $set: { isActive: false } },
    )
    return
  }

  let trackingUrl: string | undefined
  if (matchedRule.shortLinkId) {
    const shortLink = await tb_shortLinks
      .findOne({ id: matchedRule.shortLinkId, userId: account.userId })
      .lean()
    if (shortLink) trackingUrl = `${env.SHORT_DOMAIN}/r/${shortLink.slug}`
  }

  const vars = { nome: senderName, username: senderName, link: trackingUrl ?? '' }
  const wantsPublic = matchedRule.actionChannel === 'PUBLIC_REPLY' || matchedRule.actionChannel === 'BOTH'
  const wantsDm = matchedRule.actionChannel === 'DIRECT_MESSAGE' || matchedRule.actionChannel === 'BOTH'

  const replyMessage = wantsPublic ? renderTemplate(matchedRule.publicTemplates, vars) : ''
  const dmMessage = wantsDm ? renderTemplate(matchedRule.dmTemplates, vars) : ''

  // Cota mensal: incremento atômico condicionado a actionsUsed < quota.
  // Só é debitada depois de todas as leituras/montagem de mensagem darem certo:
  // erro de banco antes daqui cai no retry sem consumir cota.
  // Se uma tentativa anterior já enviou parte das mensagens (retry após falha
  // parcial), a cota daquela interação já foi debitada — não debita de novo.
  const alreadyCharged = Boolean(existingLog?.replySent || existingLog?.dmSent)
  let consumedNow = false
  if (!alreadyCharged) {
    // Admin não entra na cota (acesso administrativo é ilimitado).
    if (!access.isAdmin) {
      const reserved = await consumeMonthlyAction(account.userId, access.monthlyQuota)
      if (!reserved) {
        await recordInteractionLog({ ...baseLog, status: 'SKIPPED_QUOTA' })
        return
      }
      consumedNow = true
    }
  }

  const tokenAccount: MetaAccountToken = {
    externalId: account.externalId,
    platform: account.platform,
    accessTokenEnc: account.accessTokenEnc,
    metadata: account.metadata ?? {},
  }

  // Estado parcial persistido no log: em retry, etapas já enviadas são puladas.
  let replySent: string | null = existingLog?.replySent ?? null
  let dmSent: string | null = existingLog?.dmSent ?? null

  try {
    if (replyMessage && !replySent) {
      await replyToComment({
        account: tokenAccount,
        commentId,
        message: replyMessage,
      })
      replySent = replyMessage
    }

    if (dmMessage && !dmSent) {
      await sendDirectMessage({
        account: tokenAccount,
        commentId,
        recipientId: senderId,
        message: dmMessage,
      })
      dmSent = dmMessage
    }

    await recordInteractionLog({
      ...baseLog,
      replySent,
      dmSent,
      status: 'SENT',
      rawContext: item.payload,
    })

    if (account.healthStatus !== 'connected' || account.lastError) {
      await tb_socialAccounts.updateOne(
        { id: account.id },
        { $set: { healthStatus: 'connected', lastError: null, lastCheckedAt: new Date() } },
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Falha ao enviar pela Graph API.'
    if (isTokenError(error)) {
      await tb_socialAccounts.updateOne(
        { id: account.id },
        {
          $set: {
            healthStatus: 'needs_reconnect',
            lastError: message,
            lastCheckedAt: new Date(),
          },
        },
      )
    }
    // Nada foi enviado nesta tentativa: estorna a cota (o retry cobra de novo).
    // Se algo já saiu, mantém o débito e preserva o estado parcial no log.
    if (consumedNow && !replySent && !dmSent) {
      await refundMonthlyAction(account.userId).catch((refundError: unknown) => {
        console.error('[fila] falha ao estornar cota:', refundError)
      })
    }
    await recordInteractionLog({
      ...baseLog,
      replySent,
      dmSent,
      status: 'FAILED',
      error: message,
      rawContext: item.payload,
    })
    throw error
  }
}

export interface QueueCycleResult {
  claimed: number
  processed: number
  failed: number
}

/** Executa um ciclo: reserva até BATCH_SIZE itens e processa em ordem FIFO. */
export async function processQueueBatch(limit = BATCH_SIZE): Promise<QueueCycleResult> {
  const batch = await claimBatch(limit)
  const result: QueueCycleResult = { claimed: batch.length, processed: 0, failed: 0 }
  if (batch.length === 0) return result

  // Todos os itens do lote foram reservados com o mesmo claimToken pelo
  // claimBatch; usá-lo nos updates impede que um worker cujo lock expirou
  // altere um item que já foi reivindicado por outro worker.
  const claimToken = batch[0]?.claimToken ?? null
  const idsToDone: IWebhookQueue['_id'][] = []

  for (const item of batch) {
    try {
      await processSingleItem(item)
      idsToDone.push(item._id)
      result.processed += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Erro desconhecido'
      const claimedFilter = claimToken
        ? { _id: item._id, status: 'PROCESSING' as const, claimToken }
        : { _id: item._id, status: 'PROCESSING' as const }
      if (item.attempts >= Math.max(1, item.maxAttempts || MAX_ATTEMPTS)) {
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
        await tb_webhookQueue.updateOne(claimedFilter, {
          $set: {
            status: 'FAILED',
            lastError: message,
            claimToken: null,
            lockedAt: null,
            nextRunAt: expiresAt,
            expiresAt,
          },
        })
      } else {
        await tb_webhookQueue.updateOne(claimedFilter, {
          $set: {
            status: 'PENDING',
            lastError: message,
            claimToken: null,
            lockedAt: null,
            nextRunAt: new Date(Date.now() + item.attempts * RETRY_BASE_MS),
            expiresAt: null,
          },
        })
      }
      result.failed += 1
    }
  }

  if (idsToDone.length > 0) {
    // DONE mantém o documento (e o índice único de externalEventId) por 30
    // dias (TTL), bloqueando reentregas duplicadas da Meta após o sucesso.
    const doneFilter = claimToken
      ? { _id: { $in: idsToDone }, status: 'PROCESSING' as const, claimToken }
      : { _id: { $in: idsToDone }, status: 'PROCESSING' as const }
    await tb_webhookQueue.updateMany(doneFilter, {
      $set: {
        status: 'DONE',
        claimToken: null,
        lockedAt: null,
        lastError: null,
        // Retenção de 30 dias para bloquear reentregas duplicadas da Meta.
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    })
  }

  return result
}

let workerRunning = false
let shuttingDown = false

/** Loop contínuo do worker (processo contínuo da VPS). */
export async function runQueueLoop(): Promise<void> {
  let cycleCount = 0
  while (!shuttingDown) {
    try {
      if (cycleCount % 30 === 0) await recoverStuckJobs()
      cycleCount += 1

      const result = await processQueueBatch(BATCH_SIZE)
      if (result.claimed === 0) {
        await sleep(IDLE_DELAY_MS)
      } else {
        await sleep(CYCLE_DELAY_MS)
      }
    } catch (error) {
      console.error('[fila] erro no ciclo da fila MongoDB:', error)
      await sleep(IDLE_DELAY_MS)
    }
  }
}

/** Inicia o worker uma única vez. Retorna uma função para encerrá-lo. */
export function startQueueWorker(): () => void {
  if (workerRunning) return stopQueueWorker
  workerRunning = true
  shuttingDown = false
  void runQueueLoop().finally(() => {
    workerRunning = false
  })
  return stopQueueWorker
}

export function stopQueueWorker(): void {
  shuttingDown = true
}

export function isQueueWorkerRunning(): boolean {
  return workerRunning
}

export async function getQueueStats(): Promise<{
  pending: number
  processing: number
  failed: number
  workerRunning: boolean
}> {
  const [pending, processing, failed] = await Promise.all([
    tb_webhookQueue.countDocuments({ status: 'PENDING' }),
    tb_webhookQueue.countDocuments({ status: 'PROCESSING' }),
    tb_webhookQueue.countDocuments({ status: 'FAILED' }),
  ])
  return { pending, processing, failed, workerRunning }
}
