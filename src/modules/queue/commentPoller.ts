import { env, isProduction } from '../../config/env.ts'
import { decryptToken } from '../../helpers/crypto.ts'
import tb_commentPollStates, { type ICommentPollState } from '../../domains/schemas/tb_commentPollStates.ts'
import tb_socialAccounts, { type ISocialAccount } from '../../domains/schemas/tb_socialAccounts.ts'
import tb_automationRules, { type IAutomationRule } from '../../domains/schemas/tb_automationRules.ts'
import tb_webhookQueue from '../../domains/schemas/tb_webhookQueue.ts'
import tb_interactionLogs from '../../domains/schemas/tb_interactionLogs.ts'
import {
  MetaCommentsError,
  fetchMediaComments,
  fetchRecentMediaIds,
  type MetaCommentItem,
  type MetaCommentsFetch,
  type MetaCommentsPlatform,
} from '../../providers/metaComments.ts'

// ============================================================================
// Fallback de polling de comentários (quando o webhook da Meta não entrega).
//
// O poller lê os comentários dos posts com automação ativa via Graph API,
// aplica as mesmas regras da fila (post, gatilho, cooldown fica no worker) e
// enfileira os novos em `tb_webhookQueue` com o MESMO `externalEventId` do
// webhook (`${platform}:${commentId}`). Assim:
//  - o worker FIFO existente processa resposta pública/DM sem mudanças;
//  - webhook e polling são idempotentes entre si (índice único + logs);
//  - comentários anteriores à ativação do polling (ou à criação da regra)
//    nunca são respondidos (linha de base `activatedAt`/`watermarkAt`).
// ============================================================================

const ACCOUNT_STATE_MEDIA_ID = '*'
const MAX_ERROR_MESSAGE_LENGTH = 300

export interface CommentPollError {
  accountId: string
  mediaId: string | null
  message: string
}

export interface CommentPollSummary {
  ranAt: string
  disabled: boolean
  accounts: number
  mediaPolled: number
  commentsFetched: number
  enqueued: number
  skippedOld: number
  skippedNoAuthor: number
  skippedSelf: number
  skippedNoRule: number
  skippedDuplicate: number
  errors: CommentPollError[]
}

type PollRule = Pick<
  IAutomationRule,
  'id' | 'socialAccountId' | 'postExternalId' | 'triggerType' | 'keywords' | 'isActive' | 'createdAt'
>

export interface CommentCandidate {
  comment: MetaCommentItem
  externalEventId: string
  payload: Record<string, unknown>
  ruleId: string
}

export interface SelectCommentsResult {
  candidates: CommentCandidate[]
  skippedOld: number
  skippedNoAuthor: number
  skippedSelf: number
  skippedNoRule: number
}

export interface SelectCommentsInput {
  platform: MetaCommentsPlatform
  accountExternalId: string
  businessIds: ReadonlySet<string>
  comments: MetaCommentItem[]
  watermarkAt: Date
  rules: PollRule[]
}

export interface BuildQueueDocInput {
  platform: MetaCommentsPlatform
  accountExternalId: string
  userId: string
  socialAccountId: string
  postExternalId: string
  externalEventId: string
  payload: Record<string, unknown>
  now: Date
}

function ruleMatchesComment(
  rule: PollRule,
  mediaId: string,
  textLower: string,
  commentAt: Date,
): boolean {
  if (!rule.isActive) return false
  if (rule.postExternalId !== null && rule.postExternalId !== mediaId) return false
  const created = rule.createdAt instanceof Date ? rule.createdAt : new Date(rule.createdAt)
  if (Number.isNaN(created.getTime()) || commentAt.getTime() < created.getTime()) return false
  if (rule.triggerType === 'COMMENT_ANY') return true
  if (rule.triggerType === 'COMMENT_KEYWORD') {
    return (rule.keywords ?? []).some((keyword) => {
      const normalized = String(keyword).trim().toLowerCase()
      return normalized.length > 0 && textLower.includes(normalized)
    })
  }
  return false
}

/**
 * Escolhe a regra que deve responder ao comentário, respeitando a ordem da
 * fila: regra específica do post tem prioridade sobre a regra geral (`null`)
 * e, empatadas, a mais antiga vence.
 */
export function pickMatchingRuleForComment(
  rules: PollRule[],
  mediaId: string,
  text: string,
  commentAt: Date,
): PollRule | null {
  const textLower = text.toLowerCase()
  const ordered = [...rules].sort((a, b) => {
    const specificDiff = Number(Boolean(b.postExternalId)) - Number(Boolean(a.postExternalId))
    if (specificDiff !== 0) return specificDiff
    const aTime = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime()
    const bTime = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime()
    return aTime - bTime
  })
  return ordered.find((rule) => ruleMatchesComment(rule, mediaId, textLower, commentAt)) ?? null
}

export function buildExternalEventId(platform: MetaCommentsPlatform, commentId: string): string {
  return `${platform}:${commentId}`
}

/**
 * Monta o payload no mesmo formato do webhook da Meta para o worker existente
 * (`from.id`, `from.username/name`, `media.id`, `text`/`message`, `id`).
 */
export function buildCommentPayload(
  platform: MetaCommentsPlatform,
  comment: MetaCommentItem,
): Record<string, unknown> {
  const timestamp = comment.timestampRaw ?? comment.timestamp?.toISOString() ?? null
  if (platform === 'INSTAGRAM') {
    const from: Record<string, unknown> = { id: comment.fromId }
    if (comment.fromUsername) from['username'] = comment.fromUsername
    return {
      id: comment.id,
      text: comment.text,
      timestamp,
      from,
      media: { id: comment.mediaId },
      parent_id: comment.parentId,
    }
  }
  const from: Record<string, unknown> = { id: comment.fromId }
  if (comment.fromUsername) from['name'] = comment.fromUsername
  return {
    id: comment.id,
    comment_id: comment.id,
    post_id: comment.mediaId,
    message: comment.text,
    timestamp,
    from,
    parent_id: comment.parentId,
  }
}

/**
 * Filtra os comentários que devem entrar na fila:
 *  - somente comentários com timestamp >= watermark (linha de base);
 *  - ignora sem autor, da própria conta e sem regra ativa compatível;
 *  - deduplica por `externalEventId` dentro do próprio lote.
 */
export function selectCommentsForEnqueue(input: SelectCommentsInput): SelectCommentsResult {
  const result: SelectCommentsResult = {
    candidates: [],
    skippedOld: 0,
    skippedNoAuthor: 0,
    skippedSelf: 0,
    skippedNoRule: 0,
  }
  const seen = new Set<string>()
  for (const comment of input.comments) {
    if (!comment.timestamp) {
      // Não dá para garantir que é novo sem timestamp: trata como antigo.
      result.skippedOld += 1
      continue
    }
    if (comment.timestamp.getTime() < input.watermarkAt.getTime()) {
      result.skippedOld += 1
      continue
    }
    if (!comment.fromId) {
      result.skippedNoAuthor += 1
      continue
    }
    if (!comment.id) {
      result.skippedNoAuthor += 1
      continue
    }
    if (input.businessIds.has(comment.fromId)) {
      result.skippedSelf += 1
      continue
    }
    const rule = pickMatchingRuleForComment(input.rules, comment.mediaId, comment.text, comment.timestamp)
    if (!rule) {
      result.skippedNoRule += 1
      continue
    }
    const externalEventId = buildExternalEventId(input.platform, comment.id)
    if (seen.has(externalEventId)) continue
    seen.add(externalEventId)
    result.candidates.push({
      comment,
      externalEventId,
      payload: buildCommentPayload(input.platform, comment),
      ruleId: rule.id,
    })
  }
  return result
}

export function buildPollQueueDoc(input: BuildQueueDocInput): Record<string, unknown> {
  return {
    platform: input.platform,
    accountExternalId: input.accountExternalId,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    postExternalId: input.postExternalId,
    externalEventId: input.externalEventId,
    payload: input.payload,
    status: 'PENDING',
    attempts: 0,
    maxAttempts: env.QUEUE_MAX_ATTEMPTS,
    nextRunAt: input.now,
    claimToken: null,
    lockedAt: null,
    lastError: null,
    expiresAt: null,
  }
}

function isDuplicateOnlyError(error: unknown): boolean {
  const mongoError = error as { code?: number; writeErrors?: Array<{ code?: number }> }
  if (mongoError.code === 11000) return true
  return (
    Array.isArray(mongoError.writeErrors) &&
    mongoError.writeErrors.length > 0 &&
    mongoError.writeErrors.every((writeError) => writeError.code === 11000)
  )
}

function extractDuplicateInsert(error: unknown, attempted: number): { inserted: number; duplicates: number } | null {
  if (!isDuplicateOnlyError(error)) return null
  const mongoError = error as { writeErrors?: Array<{ code?: number }> }
  const duplicates = Array.isArray(mongoError.writeErrors)
    ? mongoError.writeErrors.filter((writeError) => writeError.code === 11000).length
    : 0
  return { inserted: Math.max(0, attempted - duplicates), duplicates }
}

function sanitizePollError(error: unknown): string {
  let message = 'Erro desconhecido no polling de comentários.'
  if (error instanceof MetaCommentsError) {
    message = error.message
  } else if (error instanceof Error) {
    message = error.message
  }
  if (/access_token|Bearer\s/i.test(message)) {
    return 'Falha ao consultar a Meta.'
  }
  return message.slice(0, MAX_ERROR_MESSAGE_LENGTH)
}

function resolvePollingToken(account: ISocialAccount): string | null {
  if (!env.META_GRAPH_ENABLED) return null
  if (account.metadata?.['mock'] === true) return null
  let token = ''
  try {
    token = decryptToken(account.accessTokenEnc)
  } catch {
    throw new Error('Não foi possível descriptografar o token da conta. Reconecte a conta.')
  }
  if (!token || token.startsWith('dev-')) {
    if (isProduction) throw new Error('Token da conta inválido. Reconecte a conta.')
    // Em desenvolvimento, contas com token fictício não têm Graph API real.
    return null
  }
  return token
}

async function getOrCreateAccountState(
  account: ISocialAccount,
  now: Date,
): Promise<ICommentPollState> {
  const filter = {
    platform: account.platform,
    accountExternalId: account.externalId,
    mediaId: ACCOUNT_STATE_MEDIA_ID,
  }
  try {
    const state = await tb_commentPollStates
      .findOneAndUpdate(
        filter,
        {
          $setOnInsert: {
            userId: account.userId,
            socialAccountId: account.id,
            activatedAt: now,
            watermarkAt: null,
            lastPolledAt: null,
            lastError: null,
          },
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
      )
      .lean()
    return state as unknown as ICommentPollState
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error
    const existing = await tb_commentPollStates.findOne(filter).lean()
    if (existing) return existing as unknown as ICommentPollState
    throw error
  }
}

async function getOrCreateMediaState(
  account: ISocialAccount,
  mediaId: string,
  activatedAt: Date,
): Promise<ICommentPollState> {
  const filter = {
    platform: account.platform,
    accountExternalId: account.externalId,
    mediaId,
  }
  try {
    const state = await tb_commentPollStates
      .findOneAndUpdate(
        filter,
        {
          $setOnInsert: {
            userId: account.userId,
            socialAccountId: account.id,
            activatedAt: null,
            watermarkAt: activatedAt,
            lastPolledAt: null,
            lastError: null,
          },
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
      )
      .lean()
    return state as unknown as ICommentPollState
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error
    const existing = await tb_commentPollStates.findOne(filter).lean()
    if (existing) return existing as unknown as ICommentPollState
    throw error
  }
}

function emptySummary(now: Date, disabled: boolean): CommentPollSummary {
  return {
    ranAt: now.toISOString(),
    disabled,
    accounts: 0,
    mediaPolled: 0,
    commentsFetched: 0,
    enqueued: 0,
    skippedOld: 0,
    skippedNoAuthor: 0,
    skippedSelf: 0,
    skippedNoRule: 0,
    skippedDuplicate: 0,
    errors: [],
  }
}

interface PollAccountContext {
  account: ISocialAccount
  platform: MetaCommentsPlatform
  token: string
  rules: PollRule[]
  accountState: ICommentPollState
  activatedAt: Date
  businessIds: Set<string>
  mediaIds: string[]
}

interface PollTask {
  context: PollAccountContext
  mediaId: string
}

async function pollMediaTask(input: {
  context: PollAccountContext
  mediaId: string
  now: Date
  fetchImpl: MetaCommentsFetch | undefined
  summary: CommentPollSummary
}): Promise<void> {
  const { context, mediaId, now, summary } = input
  const { account, platform, token, rules, activatedAt, businessIds } = context
  summary.mediaPolled += 1
  let mediaState: ICommentPollState | null = null
  try {
    mediaState = await getOrCreateMediaState(account, mediaId, activatedAt)
    const watermarkAt = mediaState.watermarkAt ?? activatedAt

    const comments = await fetchMediaComments({
      platform,
      mediaId,
      accessToken: token,
      maxPages: env.COMMENT_POLL_MAX_PAGES,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    })
    summary.commentsFetched += comments.length

    const selection = selectCommentsForEnqueue({
      platform,
      accountExternalId: account.externalId,
      businessIds,
      comments,
      watermarkAt,
      rules,
    })
    summary.skippedOld += selection.skippedOld
    summary.skippedNoAuthor += selection.skippedNoAuthor
    summary.skippedSelf += selection.skippedSelf
    summary.skippedNoRule += selection.skippedNoRule

    const eventIds = selection.candidates.map((candidate) => candidate.externalEventId)
    let existingIds = new Set<string>()
    if (eventIds.length > 0) {
      const [queued, logged] = await Promise.all([
        tb_webhookQueue
          .find({ externalEventId: { $in: eventIds } })
          .select({ externalEventId: 1 })
          .lean(),
        tb_interactionLogs
          .find({ externalEventId: { $in: eventIds } })
          .select({ externalEventId: 1 })
          .lean(),
      ])
      existingIds = new Set(
        [...queued, ...logged].map((doc) => String((doc as { externalEventId?: unknown }).externalEventId ?? '')),
      )
    }

    const fresh = selection.candidates.filter(
      (candidate) => !existingIds.has(candidate.externalEventId),
    )
    summary.skippedDuplicate += selection.candidates.length - fresh.length

    if (fresh.length > 0) {
      // Ordena por horário do comentário dentro do post (FIFO) e enfileira
      // com os campos de controle por usuário e por post para o rodízio justo.
      fresh.sort((a, b) => {
        const aTime = a.comment.timestamp?.getTime() ?? 0
        const bTime = b.comment.timestamp?.getTime() ?? 0
        return aTime - bTime
      })
      const docs = fresh.map((candidate) =>
        buildPollQueueDoc({
          platform,
          accountExternalId: account.externalId,
          userId: account.userId,
          socialAccountId: account.id,
          postExternalId: mediaId,
          externalEventId: candidate.externalEventId,
          payload: candidate.payload,
          now,
        }),
      )
      try {
        const inserted = await tb_webhookQueue.insertMany(docs, { ordered: false })
        summary.enqueued += inserted.length
      } catch (error) {
        const duplicateInsert = extractDuplicateInsert(error, docs.length)
        if (!duplicateInsert) throw error
        summary.enqueued += duplicateInsert.inserted
        summary.skippedDuplicate += duplicateInsert.duplicates
      }
    }

    let latestCommentAt: Date | null = null
    for (const comment of comments) {
      if (comment.timestamp && (!latestCommentAt || comment.timestamp > latestCommentAt)) {
        latestCommentAt = comment.timestamp
      }
    }
    const nextWatermark =
      latestCommentAt && latestCommentAt.getTime() > watermarkAt.getTime()
        ? latestCommentAt
        : watermarkAt
    await tb_commentPollStates.updateOne(
      { _id: mediaState._id },
      { $set: { watermarkAt: nextWatermark, lastPolledAt: now, lastError: null } },
    )
  } catch (error) {
    const message = sanitizePollError(error)
    summary.errors.push({ accountId: account.id, mediaId, message })
    if (mediaState?._id) {
      await tb_commentPollStates
        .updateOne(
          { _id: mediaState._id },
          { $set: { lastPolledAt: now, lastError: message } },
        )
        .catch(() => {})
    }
  }
}

async function runPoll(input: {
  now: Date
  fetchImpl: MetaCommentsFetch | undefined
}): Promise<CommentPollSummary> {
  const summary = emptySummary(input.now, false)
  if (!env.COMMENT_POLL_ENABLED) {
    summary.disabled = true
    return summary
  }

  const accounts = (await tb_socialAccounts
    .find({ platform: { $in: ['INSTAGRAM', 'FACEBOOK'] }, isActive: true })
    .lean()) as unknown as ISocialAccount[]
  summary.accounts = accounts.length

  // 1) Prepara cada conta/post individualmente: token, regras, linha de base
  //    (ativada por usuário/conta) e posts-alvo. Uma conta com erro não impede
  //    as demais de serem consultadas.
  const contexts: PollAccountContext[] = []
  for (const account of accounts) {
    try {
      const token = resolvePollingToken(account)
      if (!token) continue

      const platform = account.platform as MetaCommentsPlatform
      const rules = (await tb_automationRules
        .find({
          socialAccountId: account.id,
          isActive: true,
          triggerType: { $in: ['COMMENT_ANY', 'COMMENT_KEYWORD'] },
        })
        .lean()) as unknown as PollRule[]

      const accountState = await getOrCreateAccountState(account, input.now)
      const activatedAt = accountState.activatedAt ?? input.now

      if (rules.length === 0) {
        await tb_commentPollStates
          .updateOne(
            { _id: accountState._id },
            { $set: { lastPolledAt: input.now, lastError: null } },
          )
          .catch(() => {})
        continue
      }

      const targets = new Set<string>()
      let hasGeneralRule = false
      for (const rule of rules) {
        if (rule.postExternalId) targets.add(rule.postExternalId)
        else hasGeneralRule = true
      }

      if (hasGeneralRule) {
        try {
          const recentIds = await fetchRecentMediaIds({
            platform,
            externalId: account.externalId,
            accessToken: token,
            limit: Math.min(env.COMMENT_POLL_MAX_MEDIA_PER_ACCOUNT, 25),
            ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          })
          for (const mediaId of recentIds) targets.add(mediaId)
        } catch (error) {
          summary.errors.push({
            accountId: account.id,
            mediaId: null,
            message: sanitizePollError(error),
          })
        }
      }

      const mediaIds = [...targets].slice(0, env.COMMENT_POLL_MAX_MEDIA_PER_ACCOUNT)
      if (mediaIds.length === 0) {
        await tb_commentPollStates
          .updateOne(
            { _id: accountState._id },
            { $set: { lastPolledAt: input.now, lastError: null } },
          )
          .catch(() => {})
        continue
      }

      const businessIds = new Set(
        [account.externalId, String(account.metadata?.['instagramBusinessId'] ?? '')].filter(
          (id) => id.length > 0,
        ),
      )

      contexts.push({
        account,
        platform,
        token,
        rules,
        accountState,
        activatedAt,
        businessIds,
        mediaIds,
      })
    } catch (error) {
      summary.errors.push({
        accountId: account.id,
        mediaId: null,
        message: sanitizePollError(error),
      })
    }
  }

  // 2) Agenda por usuário: cada usuário tem sua própria fila de tarefas
  //    (posts das suas contas) e o loop intercala um post por usuário a cada
  //    rodada. Assim uma conta com muitos posts não atrasa os outros usuários.
  const tasksByUser = new Map<string, PollTask[]>()
  for (const context of contexts) {
    const userKey = context.account.userId || `account:${context.account.id}`
    let tasks = tasksByUser.get(userKey)
    if (!tasks) {
      tasks = []
      tasksByUser.set(userKey, tasks)
    }
    for (const mediaId of context.mediaIds) {
      tasks.push({ context, mediaId })
    }
  }

  const userQueues = [...tasksByUser.values()]
  const pointers = userQueues.map(() => 0)
  let remaining = userQueues.reduce((total, queue) => total + queue.length, 0)
  while (remaining > 0) {
    for (let index = 0; index < userQueues.length; index += 1) {
      const queue = userQueues[index]
      const pointer = pointers[index] ?? 0
      if (!queue || pointer >= queue.length) continue
      const task = queue[pointer]
      pointers[index] = pointer + 1
      remaining -= 1
      if (!task) continue
      await pollMediaTask({
        context: task.context,
        mediaId: task.mediaId,
        now: input.now,
        fetchImpl: input.fetchImpl,
        summary,
      })
    }
  }

  for (const context of contexts) {
    await tb_commentPollStates
      .updateOne(
        { _id: context.accountState._id },
        { $set: { lastPolledAt: input.now, lastError: null } },
      )
      .catch(() => {})
  }

  return summary
}

let pollInFlight: Promise<CommentPollSummary> | null = null

/** Executa uma rodada de polling (protegida contra sobreposição no processo). */
export function pollNewComments(
  options: { now?: Date | undefined; fetchImpl?: MetaCommentsFetch | undefined } = {},
): Promise<CommentPollSummary> {
  if (pollInFlight) return pollInFlight
  const run = runPoll({
    now: options.now ?? new Date(),
    fetchImpl: options.fetchImpl,
  }).finally(() => {
    pollInFlight = null
  })
  pollInFlight = run
  return run
}

let intervalHandle: NodeJS.Timeout | null = null
let initialHandle: NodeJS.Timeout | null = null

export function stopCommentPoller(): void {
  if (intervalHandle) clearInterval(intervalHandle)
  if (initialHandle) clearTimeout(initialHandle)
  intervalHandle = null
  initialHandle = null
}

/**
 * Inicia o loop de polling no processo contínuo (VPS Oracle Cloud). Sem
 * processo contínuo o loop não roda; o endpoint `/queue/cron` chama
 * `pollNewComments()` antes da fila.
 */
export function startCommentPoller(): () => void {
  if (!env.COMMENT_POLL_ENABLED || intervalHandle) return stopCommentPoller
  const tick = (): void => {
    void pollNewComments()
      .then((summary) => {
        if (summary.enqueued > 0 || summary.errors.length > 0) {
          console.log(
            `[poll] contas=${summary.accounts} posts=${summary.mediaPolled} enfileirados=${summary.enqueued} erros=${summary.errors.length}`,
          )
          for (const error of summary.errors) {
            console.warn(`[poll] conta=${error.accountId} post=${error.mediaId ?? '-'}: ${error.message}`)
          }
        }
      })
      .catch((error: unknown) => {
        console.error('[poll] falha inesperada no ciclo de polling:', error)
      })
  }
  initialHandle = setTimeout(tick, 5_000)
  initialHandle.unref?.()
  intervalHandle = setInterval(tick, env.COMMENT_POLL_INTERVAL_MS)
  intervalHandle.unref?.()
  console.log(
    `[poll] polling de comentários ativo (a cada ${Math.round(env.COMMENT_POLL_INTERVAL_MS / 1000)}s).`,
  )
  return stopCommentPoller
}

export function isCommentPollerRunning(): boolean {
  return intervalHandle !== null
}
