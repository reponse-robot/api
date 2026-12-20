import type { Request, Response } from 'express'
import { env } from '../../config/env.ts'
import tb_oauthSessions, { type IOAuthCandidateStored } from '../../domains/schemas/tb_oauthSessions.ts'
import tb_socialAccounts, {
  type ISocialAccount,
  type SocialPlatform,
} from '../../domains/schemas/tb_socialAccounts.ts'
import { decryptToken, encryptToken } from '../../helpers/crypto.ts'
import { authUserId, sendData, sendError, str } from '../../helpers/http.ts'
import { signOAuthState, verifyOAuthState } from '../../helpers/oauthState.ts'
import {
  MetaOAuthError,
  buildOAuthUrl,
  discoverMetaAssets,
  exchangeCodeForToken,
  exchangeForLongLivedToken,
  getMetaOAuthConfig,
  getMetaOAuthStatus,
} from '../../providers/metaOAuth.ts'
import { getPlanAccess } from '../plans/planAccessService.ts'
import {
  checkAccountQuota,
  upsertOAuthAccount,
  type PublicSocialAccount,
} from './socialAccountService.ts'

interface OAuthIncomingQuery {
  code?: unknown
  state?: unknown
  error?: unknown
  error_description?: unknown
}

function frontUrl(query: Record<string, string>): string {
  const base = `${env.APP_URL.replace(/\/+$/, '')}/contas`
  return `${base}?${new URLSearchParams(query).toString()}`
}

/** Redireciona para o front com um motivo amigável (nunca detalhes técnicos). */
function redirectError(res: Response, reason: string): void {
  res.redirect(302, frontUrl({ oauth: 'error', reason }))
}

function logOAuthError(context: string, step: string, error: unknown): void {
  if (error instanceof MetaOAuthError) {
    // Sem URL, sem token, sem code: só status/código da Meta para diagnóstico.
    console.error(`[oauth] ${context} falhou em ${step}:`, {
      httpStatus: error.httpStatus,
      metaCode: error.metaCode,
    })
    return
  }
  const name = error instanceof Error ? error.name : 'UnknownError'
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : ''
  console.error(`[oauth] ${context} falhou em ${step}:`, { name, code })
}

function accountKey(platform: SocialPlatform, externalId: string): string {
  return `${platform}:${externalId}`
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000
}

/** Metadados públicos do candidato: só campos conhecidos e sem segredos. */
function sanitizeCandidateMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  const safe: Record<string, unknown> = {}
  if (!metadata) return safe
  for (const key of ['source', 'oauth', 'pageId', 'pageName', 'instagramBusinessId']) {
    const value = metadata[key]
    if (typeof value === 'string' || typeof value === 'boolean' || value === null) {
      safe[key] = value
    }
  }
  return safe
}

export interface PublicOAuthCandidate {
  id: string
  platform: SocialPlatform
  externalId: string
  username: string
  name: string
  pageId: string | null
  metadata: Record<string, unknown>
  alreadyConnected: boolean
  existingAccountId: string | null
  /** `false` quando a conta já pertence a outro usuário do Comentou. */
  available: boolean
}

export default class SocialAccountOAuthController {
  /** Informa ao front se o botão de conexão automática está disponível (sem segredos). */
  static status(_req: Request, res: Response): Response {
    const status = getMetaOAuthStatus()
    return sendData(res, {
      enabled: status.enabled,
      hasConfigId: status.hasConfigId,
      missing: status.missing,
    })
  }

  /** Autenticado: gera o state assinado e devolve a URL do diálogo da Meta. */
  static async start(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const config = getMetaOAuthConfig()
    const status = getMetaOAuthStatus(config)
    if (!status.enabled) {
      return sendError(
        res,
        503,
        'A conexão automática com a Meta não está configurada neste ambiente. Use a conexão manual (avançado).',
        { code: 'META_OAUTH_NOT_CONFIGURED' },
      )
    }

    const state = signOAuthState(userId)
    const url = buildOAuthUrl({
      appId: config.appId,
      redirectUri: config.redirectUri,
      state,
      configId: config.configId,
      scopes: config.scopes,
      version: config.version,
      dialogBaseUrl: config.dialogBaseUrl,
    })
    return sendData(res, { url })
  }

  /**
   * Callback público (a Meta redireciona o navegador sem Authorization).
   * Valida o state (CSRF/expiração), troca o code por token no servidor,
   * descobre contas e cria a sessão temporária com tokens criptografados.
   */
  static async callback(req: Request, res: Response): Promise<void> {
    const query = (req.query ?? {}) as OAuthIncomingQuery
    const state = str(query.state)
    const code = str(query.code)
    const errorParam = str(query.error)

    if (errorParam) {
      res.redirect(302, frontUrl({ oauth: 'error', reason: errorParam === 'access_denied' ? 'access_denied' : 'meta_error' }))
      return
    }
    if (!state) {
      redirectError(res, 'invalid_state')
      return
    }
    const verified = verifyOAuthState(state)
    if (!verified) {
      redirectError(res, 'invalid_state')
      return
    }
    if (!code) {
      redirectError(res, 'missing_code')
      return
    }

    const config = getMetaOAuthConfig()
    if (!getMetaOAuthStatus(config).enabled) {
      redirectError(res, 'config')
      return
    }

    let step = 'token_exchange'
    try {
      const shortLived = await exchangeCodeForToken({
        code,
        appId: config.appId,
        appSecret: config.appSecret,
        redirectUri: config.redirectUri,
        version: config.version,
        baseUrl: config.baseUrl,
      })

      step = 'long_lived_token'
      const longLived = await exchangeForLongLivedToken({
        accessToken: shortLived.accessToken,
        appId: config.appId,
        appSecret: config.appSecret,
        version: config.version,
        baseUrl: config.baseUrl,
      })

      step = 'list_assets'
      const candidates = await discoverMetaAssets(longLived.accessToken, {
        version: config.version,
        baseUrl: config.baseUrl,
        tokenExpiresAt: longLived.expiresAt,
      })

      if (candidates.length === 0) {
        res.redirect(302, frontUrl({ oauth: 'empty' }))
        return
      }

      step = 'save_session'
      const now = Date.now()
      const created = await tb_oauthSessions.create({
        userId: verified.userId,
        provider: 'meta',
        candidates: candidates.map((candidate) => ({
          key: candidate.key,
          platform: candidate.platform,
          externalId: candidate.externalId,
          username: candidate.username,
          name: candidate.name,
          pageId: candidate.pageId,
          pageName: candidate.pageName,
          // Tokens nunca são persistidos em texto puro, nem na sessão temporária.
          accessTokenEnc: encryptToken(candidate.accessToken),
          tokenExpiresAt: candidate.tokenExpiresAt,
          metadata: candidate.metadata,
        })),
        expiresAt: new Date(now + env.META_OAUTH_SESSION_TTL_MS),
      })

      res.redirect(302, frontUrl({ oauth: created.id }))
    } catch (error) {
      logOAuthError('callback', step, error)
      redirectError(res, step === 'save_session' ? 'server_error' : 'meta_error')
    }
  }

  /** Autenticado (dono): lista candidatos da sessão sem tokens. */
  static async session(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const sessionId = str(req.params['sessionId'])
    if (!sessionId) return sendError(res, 404, 'Sessão de conexão não encontrada.', { code: 'OAUTH_SESSION_NOT_FOUND' })

    const found = await tb_oauthSessions.findOne({ id: sessionId, userId }).lean()
    if (!found) {
      return sendError(res, 404, 'Sessão de conexão não encontrada ou já utilizada. Inicie a conexão novamente.', {
        code: 'OAUTH_SESSION_NOT_FOUND',
      })
    }
    if (found.expiresAt.getTime() <= Date.now()) {
      await tb_oauthSessions.deleteOne({ id: sessionId, userId })
      return sendError(res, 410, 'A sessão de conexão expirou. Inicie a conexão novamente.', {
        code: 'OAUTH_SESSION_EXPIRED',
      })
    }

    const candidates = (found.candidates ?? []) as IOAuthCandidateStored[]
    const existingAccounts =
      candidates.length > 0
        ? ((await tb_socialAccounts
            .find({
              $or: candidates.map((candidate) => ({
                platform: candidate.platform,
                externalId: candidate.externalId,
              })),
            })
            .lean()) as unknown as ISocialAccount[])
        : []

    const existingByKey = new Map<string, ISocialAccount>()
    for (const account of existingAccounts) {
      existingByKey.set(accountKey(account.platform, account.externalId), account)
    }

    const access = await getPlanAccess(userId)
    const quota = await checkAccountQuota({
      userId,
      isAdmin: req.auth?.type === 'admin' || access.isAdmin,
      maxAccounts: access.maxSocialAccounts,
      adding: 0,
    })

    const publicCandidates: PublicOAuthCandidate[] = candidates.map((candidate) => {
      const existing = existingByKey.get(accountKey(candidate.platform, candidate.externalId)) ?? null
      const mine = existing && existing.userId === userId ? existing : null
      return {
        id: candidate.key,
        platform: candidate.platform,
        externalId: candidate.externalId,
        username: candidate.username,
        name: candidate.name,
        pageId: candidate.pageId ?? null,
        metadata: sanitizeCandidateMetadata(candidate.metadata),
        alreadyConnected: Boolean(mine),
        existingAccountId: mine?.id ?? null,
        available: !existing || existing.userId === userId,
      }
    })

    return sendData(res, {
      id: found.id,
      provider: found.provider,
      expiresAt: found.expiresAt,
      candidates: publicCandidates,
      limit: quota.limit,
      currentCount: quota.current,
      availableSlots: quota.available,
    })
  }

  /**
   * Autenticado (dono): conecta/reconecta as contas escolhidas. A sessão é
   * consumida atomicamente (uso único); se a validação falhar antes de criar
   * qualquer conta, ela é restaurada para o usuário ajustar a seleção.
   */
  static async complete(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const sessionId = str(req.params['sessionId'])
    if (!sessionId) return sendError(res, 404, 'Sessão de conexão não encontrada.', { code: 'OAUTH_SESSION_NOT_FOUND' })

    const rawKeys: unknown = req.body?.['keys']
    if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
      return sendError(res, 400, 'Selecione ao menos uma conta para conectar.', { code: 'OAUTH_NO_SELECTION' })
    }
    const keys: string[] = []
    for (const raw of rawKeys) {
      const key = str(raw)
      if (key && !keys.includes(key)) keys.push(key)
    }
    if (keys.length === 0) {
      return sendError(res, 400, 'Selecione ao menos uma conta para conectar.', { code: 'OAUTH_NO_SELECTION' })
    }
    if (keys.length > 100) {
      return sendError(res, 400, 'Seleção de contas inválida.')
    }

    // Claim atômico: garante uso único mesmo com duas requisições simultâneas.
    const claimed = await tb_oauthSessions
      .findOneAndDelete({ id: sessionId, userId, expiresAt: { $gt: new Date() } })
      .lean()
    if (!claimed) {
      const stillThere = await tb_oauthSessions.findOne({ id: sessionId, userId }).lean()
      if (stillThere) {
        await tb_oauthSessions.deleteOne({ id: sessionId, userId })
        return sendError(res, 410, 'A sessão de conexão expirou. Inicie a conexão novamente.', {
          code: 'OAUTH_SESSION_EXPIRED',
        })
      }
      return sendError(res, 404, 'Sessão de conexão não encontrada ou já utilizada. Inicie a conexão novamente.', {
        code: 'OAUTH_SESSION_NOT_FOUND',
      })
    }

    const restoreSession = async (): Promise<void> => {
      try {
        await tb_oauthSessions.create({
          id: claimed.id,
          userId: claimed.userId,
          provider: claimed.provider,
          candidates: claimed.candidates,
          expiresAt: claimed.expiresAt,
        })
      } catch {
        // Se não for possível restaurar, o usuário refaz o OAuth com segurança.
      }
    }

    const sessionCandidates = (claimed.candidates ?? []) as IOAuthCandidateStored[]
    const selected: IOAuthCandidateStored[] = []
    for (const key of keys) {
      const candidate = sessionCandidates.find((item) => item.key === key)
      if (!candidate) {
        await restoreSession()
        return sendError(res, 400, 'Uma das contas selecionadas não está mais disponível. Reabra a conexão e tente novamente.', {
          code: 'OAUTH_INVALID_SELECTION',
        })
      }
      selected.push(candidate)
    }

    const existingAccounts = (await tb_socialAccounts
      .find({
        $or: selected.map((candidate) => ({ platform: candidate.platform, externalId: candidate.externalId })),
      })
      .lean()) as unknown as ISocialAccount[]
    const existingByKey = new Map<string, ISocialAccount>()
    for (const account of existingAccounts) {
      existingByKey.set(accountKey(account.platform, account.externalId), account)
    }

    // Conta já conectada em outro usuário: conflito, nada é criado.
    for (const candidate of selected) {
      const existing = existingByKey.get(accountKey(candidate.platform, candidate.externalId))
      if (existing && existing.userId !== userId) {
        await restoreSession()
        return sendError(res, 409, 'Uma das contas selecionadas já está conectada em outra conta do Comentou.', {
          code: 'ACCOUNT_ALREADY_CONNECTED',
        })
      }
    }

    const access = await getPlanAccess(userId)
    const isAdmin = req.auth?.type === 'admin' || access.isAdmin
    const reconnectCount = selected.filter((candidate) =>
      existingByKey.has(accountKey(candidate.platform, candidate.externalId)),
    ).length
    const newCount = selected.length - reconnectCount
    const quota = await checkAccountQuota({
      userId,
      isAdmin,
      maxAccounts: access.maxSocialAccounts,
      adding: newCount,
    })
    if (!quota.ok) {
      await restoreSession()
      const message =
        quota.available <= 0
          ? `Seu plano permite ${quota.limit} conta(s) social(is) e você já atingiu o limite. Reconecte contas já conectadas ou faça upgrade.`
          : `Seu plano permite ${quota.limit} conta(s) social(is). Você pode conectar mais ${quota.available} agora — ajuste a seleção ou faça upgrade.`
      return sendError(res, 403, message, {
        code: 'ACCOUNT_LIMIT_REACHED',
        limit: quota.limit,
        current: quota.current,
        available: quota.available,
      })
    }

    const connected: PublicSocialAccount[] = []
    const updated: PublicSocialAccount[] = []
    const skipped: Array<{ key: string; reason: string }> = []

    for (const candidate of selected) {
      const existing = existingByKey.get(accountKey(candidate.platform, candidate.externalId)) ?? null
      const input = {
        userId,
        platform: candidate.platform,
        externalId: candidate.externalId,
        username: candidate.username,
        accessToken: decryptToken(candidate.accessTokenEnc),
        tokenExpiresAt: candidate.tokenExpiresAt ?? null,
        metadata: candidate.metadata ?? {},
      }
      try {
        const result = await upsertOAuthAccount(input, existing)
        if (result.action === 'updated') updated.push(result.account)
        else connected.push(result.account)
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error
        // Corrida no índice único (platform, externalId): outra requisição criou antes.
        const concurrent = (await tb_socialAccounts
          .findOne({ platform: candidate.platform, externalId: candidate.externalId })
          .lean()) as unknown as ISocialAccount | null
        if (concurrent && concurrent.userId === userId) {
          const retry = await upsertOAuthAccount(input, concurrent)
          if (retry.action === 'updated') updated.push(retry.account)
          else connected.push(retry.account)
        } else {
          skipped.push({ key: candidate.key, reason: 'conflict' })
        }
      }
    }

    return sendData(res, { connected, updated, skipped })
  }

  /** Autenticado (dono): cancela a sessão (fecha o modal sem conectar). */
  static async cancel(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const sessionId = str(req.params['sessionId'])
    if (!sessionId) return sendError(res, 404, 'Sessão de conexão não encontrada.', { code: 'OAUTH_SESSION_NOT_FOUND' })

    const deleted = await tb_oauthSessions.findOneAndDelete({ id: sessionId, userId }).lean()
    if (!deleted) {
      return sendError(res, 404, 'Sessão de conexão não encontrada ou já finalizada.', {
        code: 'OAUTH_SESSION_NOT_FOUND',
      })
    }
    return sendData(res, { id: sessionId, canceled: true })
  }
}
