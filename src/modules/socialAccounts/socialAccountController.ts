import type { Request, Response } from 'express'
import tb_socialAccounts, {
  type ISocialAccount,
  type SocialPlatform,
} from '../../domains/schemas/tb_socialAccounts.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import { authUserId, optStr, sendData, sendError, str } from '../../helpers/http.ts'
import { decryptToken, encryptToken } from '../../helpers/crypto.ts'
import { getPlanAccess } from '../plans/planAccessService.ts'
import { checkAccountHealth, type MetaAccountToken } from '../../providers/metaGraph.ts'
import { checkAccountQuota, toPublicAccount } from './socialAccountService.ts'
import { acquireUserLock } from './userLockService.ts'
import { subscribeInstagramWebhooksBestEffort } from './socialAccountWebhookService.ts'
import {
  MetaPostsError,
  SocialPostResolveError,
  fetchAccountPosts,
  resolveSocialPost,
  type MetaPostsPlatform,
} from '../../providers/metaPosts.ts'

const PLATFORMS: SocialPlatform[] = ['INSTAGRAM', 'FACEBOOK', 'TIKTOK']

function parsePlatform(value: unknown): SocialPlatform | null {
  const raw = str(value).toUpperCase() as SocialPlatform
  return PLATFORMS.includes(raw) ? raw : null
}

function parseDate(value: unknown): Date | null | undefined {
  if (value === undefined || value === '') return undefined
  if (value === null) return null
  const date = new Date(String(value))
  return Number.isNaN(date.getTime()) ? undefined : date
}

function parseMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return { ...(value as Record<string, unknown>) }
}

function readAccountToken(accessTokenEnc: string): string | null {
  try {
    const token = decryptToken(accessTokenEnc).trim()
    return token || null
  } catch {
    return null
  }
}

function isPostsPlatform(platform: string): platform is MetaPostsPlatform {
  return platform === 'INSTAGRAM' || platform === 'FACEBOOK'
}

export default class SocialAccountController {
  static async list(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const accounts = await tb_socialAccounts.find({ userId }).sort({ createdAt: 1 }).lean()
    return sendData(res, accounts.map((account) => toPublicAccount(account as unknown as ISocialAccount)))
  }

  static async create(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const platform = parsePlatform(req.body['platform'])
    const externalId = str(req.body['externalId'])
    const username = str(req.body['username']).replace(/^@/, '')
    const accessToken = str(req.body['accessToken'])
    const refreshToken = optStr(req.body['refreshToken'])
    const tokenExpiresAt = parseDate(req.body['tokenExpiresAt'])
    const metadata = parseMetadata(req.body['metadata'])

    if (!platform) return sendError(res, 400, 'Plataforma inválida. Use INSTAGRAM, FACEBOOK ou TIKTOK.')
    if (externalId.length < 3) return sendError(res, 400, 'Informe o ID externo da conta.')
    if (username.length < 1) return sendError(res, 400, 'Informe o @usuário da conta.')
    if (!accessToken) return sendError(res, 400, 'Informe o token de acesso da conta.')

    const access = await getPlanAccess(userId)
    if (platform === 'TIKTOK' && !access.resources.tiktokBeta && req.auth?.type !== 'admin') {
      return sendError(
        res,
        403,
        'O TikTok está em beta e disponível nos planos Pro e Agência.',
        { code: 'PLAN_RESOURCE_REQUIRED', resource: 'tiktokBeta' },
      )
    }

    // Lock atômico por usuário: serializa com o complete OAuth para que dois
    // fluxos concorrentes não estourem `maxSocialAccounts` (check-then-act).
    const lock = await acquireUserLock(userId)
    if (!lock) {
      return sendError(res, 409, 'Outra conexão de conta está em andamento. Tente novamente em instantes.', {
        code: 'ACCOUNT_OPERATION_IN_PROGRESS',
      })
    }

    let createdAccount: ISocialAccount | null = null
    try {
      const quota = await checkAccountQuota({
        userId,
        isAdmin: req.auth?.type === 'admin',
        maxAccounts: access.maxSocialAccounts,
        adding: 1,
      })
      if (!quota.ok) {
        return sendError(
          res,
          403,
          `Seu plano permite ${quota.limit} conta(s) social(is). Faça upgrade para conectar mais.`,
          { code: 'ACCOUNT_LIMIT_REACHED', limit: quota.limit },
        )
      }

      const duplicate = await tb_socialAccounts.findOne({ platform, externalId }).lean()
      if (duplicate) {
        return sendError(res, 409, 'Esta conta já está conectada na plataforma.')
      }

      if (platform === 'TIKTOK') {
        return sendError(
          res,
          400,
          'A conexão automática com o TikTok ainda não está liberada. Use a integração em modo beta quando anunciada.',
          { code: 'TIKTOK_BETA' },
        )
      }

      const created = await tb_socialAccounts.create({
        userId,
        platform,
        externalId,
        username,
        accessTokenEnc: encryptToken(accessToken),
        refreshTokenEnc: refreshToken ? encryptToken(refreshToken) : null,
        tokenExpiresAt: tokenExpiresAt ?? null,
        metadata: metadata ?? {},
        isActive: true,
        healthStatus: 'connected',
      })
      createdAccount = created.toObject() as unknown as ISocialAccount
    } finally {
      await lock.release()
    }

    if (!createdAccount) return sendError(res, 500, 'Não foi possível criar a conta social.')

    // Best-effort (Unified Login): conta INSTAGRAM criada manualmente também é
    // inscrita nos webhooks; falha só grava metadata sanitizada, não desfaz a conta.
    if (createdAccount.platform === 'INSTAGRAM') {
      const outcome = await subscribeInstagramWebhooksBestEffort({
        externalId: createdAccount.externalId,
        accessToken,
        metadata: createdAccount.metadata ?? {},
      })
      createdAccount = { ...createdAccount, metadata: outcome.metadata } as ISocialAccount
      try {
        await tb_socialAccounts.updateOne(
          { id: createdAccount.id, userId },
          { $set: { metadata: outcome.metadata } },
        )
      } catch (error) {
        console.error('[social-accounts] falha ao salvar metadata de inscrição em webhooks:', {
          name: error instanceof Error ? error.name : 'UnknownError',
        })
      }
    }

    return sendData(res, toPublicAccount(createdAccount), 201)
  }

  static async update(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const accountId = str(req.params['accountId'])

    const found = await tb_socialAccounts.findOne({ id: accountId, userId }).lean()
    if (!found) return sendError(res, 404, 'Conta social não encontrada.')

    const patch: Record<string, unknown> = {}

    if ('username' in req.body) {
      const username = str(req.body['username']).replace(/^@/, '')
      if (username.length < 1) return sendError(res, 400, 'Informe o @usuário da conta.')
      patch['username'] = username
    }

    if ('isActive' in req.body) {
      if (typeof req.body['isActive'] !== 'boolean') return sendError(res, 400, 'Campo isActive inválido.')
      patch['isActive'] = req.body['isActive']
    }

    if ('accessToken' in req.body && str(req.body['accessToken'])) {
      patch['accessTokenEnc'] = encryptToken(str(req.body['accessToken']))
      patch['healthStatus'] = 'connected'
      patch['lastError'] = null
      patch['lastCheckedAt'] = new Date()
    }

    if ('refreshToken' in req.body) {
      const refreshToken = optStr(req.body['refreshToken'])
      patch['refreshTokenEnc'] = refreshToken ? encryptToken(refreshToken) : null
    }

    if ('tokenExpiresAt' in req.body) {
      const parsed = parseDate(req.body['tokenExpiresAt'])
      if (parsed === undefined) return sendError(res, 400, 'Data de expiração inválida.')
      patch['tokenExpiresAt'] = parsed
    }

    if ('metadata' in req.body) {
      const metadata = parseMetadata(req.body['metadata'])
      if (metadata) patch['metadata'] = metadata
    }

    if (Object.keys(patch).length === 0) return sendError(res, 400, 'Nada para atualizar.')

    const updated = await tb_socialAccounts
      .findOneAndUpdate({ id: accountId, userId }, { $set: patch }, { new: true })
      .lean()
    return sendData(res, toPublicAccount(updated as unknown as ISocialAccount))
  }

  /** Lista os posts recentes da conta (Instagram `/media`, Facebook `/posts`). */
  static async posts(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const accountId = str(req.params['accountId'])

    const found = await tb_socialAccounts.findOne({ id: accountId, userId }).lean()
    if (!found) return sendError(res, 404, 'Conta social não encontrada.')
    if (!isPostsPlatform(found.platform)) {
      return sendError(
        res,
        400,
        'A listagem de posts está disponível apenas para contas do Instagram e do Facebook.',
        { code: 'POSTS_PLATFORM_UNSUPPORTED' },
      )
    }

    const accessToken = readAccountToken(found.accessTokenEnc)
    if (!accessToken) {
      return sendError(
        res,
        422,
        'Token da conta inválido ou indisponível. Reconecte a conta para carregar os posts.',
        { code: 'SOCIAL_ACCOUNT_TOKEN_INVALID' },
      )
    }

    const rawLimit = Number(req.query['limit'])
    const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 25

    try {
      const result = await fetchAccountPosts({
        platform: found.platform,
        externalId: found.externalId,
        accessToken,
        limit,
      })
      return sendData(res, result)
    } catch (error) {
      const message =
        error instanceof MetaPostsError
          ? error.message
          : 'Não foi possível carregar os posts recentes da conta. Tente novamente em instantes.'
      return sendError(res, 502, message, { code: 'META_POSTS_FETCH_FAILED' })
    }
  }

  /** Resolve link completo do post (ou ID puro) para o ID externo do webhook. */
  static async resolvePost(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const accountId = str(req.params['accountId'])

    const found = await tb_socialAccounts.findOne({ id: accountId, userId }).lean()
    if (!found) return sendError(res, 404, 'Conta social não encontrada.')
    if (!isPostsPlatform(found.platform)) {
      return sendError(
        res,
        400,
        'A resolução de posts está disponível apenas para contas do Instagram e do Facebook.',
        { code: 'POSTS_PLATFORM_UNSUPPORTED' },
      )
    }

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {}
    const url = str(body['url'])
    if (!url) {
      return sendError(res, 400, 'Informe o link ou ID do post.', { code: 'INVALID_POST_URL' })
    }
    if (url.length > 2000) {
      return sendError(res, 400, 'Link do post muito longo.', { code: 'INVALID_POST_URL' })
    }

    const accessToken = readAccountToken(found.accessTokenEnc)
    if (!accessToken) {
      return sendError(
        res,
        422,
        'Token da conta inválido ou indisponível. Reconecte a conta para resolver o post.',
        { code: 'SOCIAL_ACCOUNT_TOKEN_INVALID' },
      )
    }

    try {
      const resolved = await resolveSocialPost({
        platform: found.platform,
        accountExternalId: found.externalId,
        accessToken,
        url,
      })
      return sendData(res, resolved)
    } catch (error) {
      if (error instanceof SocialPostResolveError) {
        return sendError(res, error.status, error.message, { code: error.code })
      }
      const message =
        error instanceof MetaPostsError
          ? error.message
          : 'Não foi possível consultar os posts da conta agora. Tente novamente em instantes.'
      return sendError(res, 502, message, { code: 'META_POSTS_FETCH_FAILED' })
    }
  }

  static async healthCheck(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const accountId = str(req.params['accountId'])

    const found = await tb_socialAccounts.findOne({ id: accountId, userId }).lean()
    if (!found) return sendError(res, 404, 'Conta social não encontrada.')

    const tokenAccount: MetaAccountToken = {
      externalId: found.externalId,
      platform: found.platform,
      accessTokenEnc: found.accessTokenEnc,
      metadata: found.metadata ?? {},
    }
    const health = await checkAccountHealth(tokenAccount)
    const now = new Date()

    const updated = await tb_socialAccounts
      .findOneAndUpdate(
        { id: accountId, userId },
        {
          $set: {
            healthStatus: health.ok ? 'connected' : 'needs_reconnect',
            lastCheckedAt: now,
            lastError: health.ok ? null : health.detail,
          },
        },
        { new: true },
      )
      .lean()

    return sendData(res, {
      account: toPublicAccount(updated as unknown as ISocialAccount),
      ok: health.ok,
      detail: health.detail,
    })
  }

  /** Reinscreve uma conta INSTAGRAM nos webhooks da Meta (`subscribed_apps`). */
  static async subscribeWebhook(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const accountId = str(req.params['accountId'])

    const found = await tb_socialAccounts.findOne({ id: accountId, userId }).lean()
    if (!found) return sendError(res, 404, 'Conta social não encontrada.')
    if (found.platform !== 'INSTAGRAM') {
      return sendError(
        res,
        400,
        'A inscrição em webhooks está disponível apenas para contas do Instagram.',
        { code: 'WEBHOOK_SUBSCRIPTION_UNSUPPORTED' },
      )
    }

    let accessToken = ''
    try {
      accessToken = decryptToken(found.accessTokenEnc)
    } catch {
      accessToken = ''
    }
    if (!accessToken) {
      return sendError(
        res,
        422,
        'Token da conta inválido ou indisponível. Reconecte a conta para reinscrever o webhook.',
        { code: 'INSTAGRAM_TOKEN_INVALID' },
      )
    }

    const outcome = await subscribeInstagramWebhooksBestEffort({
      externalId: found.externalId,
      accessToken,
      metadata: found.metadata ?? {},
    })

    let updated = await tb_socialAccounts
      .findOneAndUpdate(
        { id: accountId, userId },
        { $set: { metadata: outcome.metadata } },
        { new: true },
      )
      .lean()
    if (!updated) {
      updated = { ...found, metadata: outcome.metadata } as unknown as typeof found
    }
    const account = toPublicAccount(updated as unknown as ISocialAccount)

    if (!outcome.ok) {
      return sendError(res, 502, outcome.detail, {
        code: 'WEBHOOK_SUBSCRIPTION_FAILED',
        account,
        ok: false,
      })
    }

    return sendData(res, {
      account,
      ok: true,
      detail: outcome.detail,
    })
  }

  static async remove(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const accountId = str(req.params['accountId'])

    const found = await tb_socialAccounts.findOne({ id: accountId, userId }).lean()
    if (!found) return sendError(res, 404, 'Conta social não encontrada.')

    await Promise.all([
      tb_automationRules.deleteMany({ userId, socialAccountId: accountId }),
      tb_socialAccounts.deleteOne({ id: accountId, userId }),
    ])

    return sendData(res, { id: accountId, removed: true })
  }
}
