import type { Request, Response } from 'express'
import tb_socialAccounts, {
  type AccountHealthStatus as IAccountHealthStatus,
  type ISocialAccount,
  type SocialPlatform,
} from '../../domains/schemas/tb_socialAccounts.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import { authUserId, optStr, sendData, sendError, str } from '../../helpers/http.ts'
import { encryptToken } from '../../helpers/crypto.ts'
import { getPlanAccess } from '../plans/planAccessService.ts'
import { checkAccountHealth, type MetaAccountToken } from '../../providers/metaGraph.ts'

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

export interface PublicSocialAccount {
  id: string
  platform: SocialPlatform
  externalId: string
  username: string
  isActive: boolean
  healthStatus: IAccountHealthStatus
  lastCheckedAt: Date | null
  lastError: string | null
  lastWebhookAt: Date | null
  tokenExpiresAt: Date | null
  hasRefreshToken: boolean
  metadata: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
}

export function toPublicAccount(account: ISocialAccount): PublicSocialAccount {
  return {
    id: account.id,
    platform: account.platform,
    externalId: account.externalId,
    username: account.username,
    isActive: account.isActive,
    healthStatus: account.healthStatus,
    lastCheckedAt: account.lastCheckedAt,
    lastError: account.lastError,
    lastWebhookAt: account.lastWebhookAt,
    tokenExpiresAt: account.tokenExpiresAt,
    hasRefreshToken: Boolean(account.refreshTokenEnc),
    metadata: account.metadata ?? {},
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  }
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

    const existingCount = await tb_socialAccounts.countDocuments({ userId })
    if (req.auth?.type !== 'admin' && existingCount >= access.maxSocialAccounts) {
      return sendError(
        res,
        403,
        `Seu plano permite ${access.maxSocialAccounts} conta(s) social(is). Faça upgrade para conectar mais.`,
        { code: 'ACCOUNT_LIMIT_REACHED', limit: access.maxSocialAccounts },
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

    return sendData(res, toPublicAccount(created.toObject() as unknown as ISocialAccount), 201)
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
