import type { Request, Response } from 'express'
import { v4 as uuidv4 } from 'uuid'
import { env, isProduction } from '../../config/env.ts'
import tb_oauthSessions, { type IOAuthCandidateStored } from '../../domains/schemas/tb_oauthSessions.ts'
import tb_socialAccounts, {
  type ISocialAccount,
  type SocialPlatform,
} from '../../domains/schemas/tb_socialAccounts.ts'
import { decryptToken, encryptToken } from '../../helpers/crypto.ts'
import { authUserId, sendData, sendError, str } from '../../helpers/http.ts'
import {
  OAUTH_NONCE_COOKIE,
  clearOAuthNonceCookie,
  oauthNonceMatches,
  readCookie,
  serializeOAuthNonceCookie,
} from '../../helpers/oauthCookie.ts'
import {
  createOAuthState,
  normalizeOAuthErrorReason,
  verifyOAuthState,
} from '../../helpers/oauthState.ts'
import {
  MetaOAuthError,
  buildOAuthUrl,
  discoverMetaAssets,
  exchangeCodeForUsableToken,
  getMetaOAuthConfig,
  getMetaOAuthStatus,
} from '../../providers/metaOAuth.ts'
import { getPlanAccess } from '../plans/planAccessService.ts'
import { subscribeInstagramWebhooksBestEffort } from './socialAccountWebhookService.ts'
import {
  checkAccountQuota,
  createOAuthAccount,
  planOAuthSelection,
  rollbackOAuthWrites,
  toRestorableSnapshot,
  updateOAuthAccount,
  type AccountQuotaResult,
  type PublicSocialAccount,
  type RestorableAccountSnapshot,
  type SaveOAuthAccountInput,
} from './socialAccountService.ts'
import { acquireUserLock, type UserLockHandle } from './userLockService.ts'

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

/**
 * Redireciona para o front com um motivo da allowlist (nunca detalhes
 * técnicos). Qualquer valor fora da allowlist vira `meta_error`.
 */
function redirectError(res: Response, reason: string): void {
  res.redirect(302, frontUrl({ oauth: 'error', reason: normalizeOAuthErrorReason(reason) }))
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
  for (const key of [
    'source',
    'oauth',
    'pageId',
    'pageName',
    'instagramBusinessId',
    'clientBusinessId',
  ]) {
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

  /**
   * Autenticado: gera state assinado + nonce de uso único, grava o nonce em
   * cookie HttpOnly (vínculo com o navegador) e devolve a URL do diálogo.
   */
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

    const { state, nonce, maxAgeSeconds } = createOAuthState(userId)
    res.setHeader(
      'Set-Cookie',
      serializeOAuthNonceCookie(nonce, { secure: isProduction, maxAgeSeconds }),
    )
    res.setHeader('Cache-Control', 'no-store')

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
   * Exige state válido (HMAC + expiração) E o cookie de nonce do navegador que
   * iniciou o fluxo (comparação em tempo constante); sem isso redireciona com
   * erro amigável sem trocar o code. O cookie é sempre apagado (single-use).
   */
  static async callback(req: Request, res: Response): Promise<void> {
    // Single-use: toda saída do callback (sucesso ou erro) apaga o cookie.
    res.setHeader('Set-Cookie', clearOAuthNonceCookie({ secure: isProduction }))
    res.setHeader('Cache-Control', 'no-store')

    const query = (req.query ?? {}) as OAuthIncomingQuery
    const state = str(query.state)
    const code = str(query.code)
    const errorParam = str(query.error)

    if (!state) {
      redirectError(res, 'invalid_state')
      return
    }
    const verified = verifyOAuthState(state)
    if (!verified) {
      redirectError(res, 'invalid_state')
      return
    }
    // Vínculo com o navegador: o nonce do cookie precisa bater com o do state.
    const cookieNonce = readCookie(req.headers['cookie'], OAUTH_NONCE_COOKIE)
    if (!oauthNonceMatches(cookieNonce, verified.nonce)) {
      redirectError(res, 'invalid_state')
      return
    }
    if (errorParam) {
      res.redirect(
        302,
        frontUrl({
          oauth: 'error',
          reason: normalizeOAuthErrorReason(errorParam === 'access_denied' ? 'access_denied' : 'meta_error'),
        }),
      )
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
      // Unified Login: o token do code pode já ser um System User token sem
      // expiração; fb_exchange_token é opcional e falha nele não aborta.
      const usableToken = await exchangeCodeForUsableToken({
        code,
        appId: config.appId,
        appSecret: config.appSecret,
        redirectUri: config.redirectUri,
        version: config.version,
        baseUrl: config.baseUrl,
      })
      if (usableToken.longLivedExchangeFailed) {
        console.warn('[oauth] fb_exchange_token falhou; seguindo com o token original do code')
      }

      step = 'list_assets'
      const candidates = await discoverMetaAssets(usableToken.accessToken, {
        version: config.version,
        baseUrl: config.baseUrl,
        tokenExpiresAt: usableToken.expiresAt,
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
   * Autenticado (dono): conecta/reconecta as contas escolhidas.
   *
   * - A sessão é consumida atomicamente (claim) e restaurada em qualquer falha
   *   antes do sucesso (validação, limite, conflito, rollback ou erro inesperado).
   * - Tudo é validado/planejado antes de gravar: decrypt dos tokens, conflito
   *   com conta de outro usuário e limite do plano (admin sem limite).
   * - Um lock atômico por usuário (`tb_userLocks`) serializa OAuth + criação
   *   manual, evitando estouro de `maxSocialAccounts` em concorrência.
   * - Se uma gravação falhar no meio (inclusive 11000 de corrida do índice
   *   único), as contas criadas nesta requisição são deletadas e as atualizadas
   *   restauradas dos snapshots; conflito responde 409 e erro inesperado 500,
   *   nunca criação parcial nem 200 com conflito.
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
        return sendError(
          res,
          400,
          'Uma das contas selecionadas não está mais disponível. Reabra a conexão e tente novamente.',
          { code: 'OAUTH_INVALID_SELECTION' },
        )
      }
      selected.push(candidate)
    }

    const connected: PublicSocialAccount[] = []
    const updated: PublicSocialAccount[] = []
    let lock: UserLockHandle | null = null

    try {
      try {
        lock = await acquireUserLock(userId)
      } catch (error) {
        await restoreSession()
        throw error
      }
      if (!lock) {
        await restoreSession()
        return sendError(res, 409, 'Outra conexão de conta está em andamento. Tente novamente em instantes.', {
          code: 'ACCOUNT_OPERATION_IN_PROGRESS',
        })
      }

      // Relê as contas já existentes dentro do lock (podem ter mudado na espera).
      let existingAccounts: ISocialAccount[]
      try {
        existingAccounts = (await tb_socialAccounts
          .find({
            $or: selected.map((candidate) => ({ platform: candidate.platform, externalId: candidate.externalId })),
          })
          .lean()) as unknown as ISocialAccount[]
      } catch (error) {
        await restoreSession()
        throw error
      }

      const existingByKey = new Map<string, ISocialAccount>()
      for (const account of existingAccounts) {
        existingByKey.set(accountKey(account.platform, account.externalId), account)
      }

      // Planejamento puro: conflito com outro usuário e separação reconexão/nova.
      const plan = planOAuthSelection({
        selected: selected.map((candidate) => ({
          key: candidate.key,
          platform: candidate.platform,
          externalId: candidate.externalId,
        })),
        existing: existingAccounts,
        userId,
      })

      if (plan.conflictKey) {
        await restoreSession()
        return sendError(res, 409, 'Uma das contas selecionadas já está conectada em outra conta do Comentou.', {
          code: 'ACCOUNT_ALREADY_CONNECTED',
        })
      }

      let quota: AccountQuotaResult
      try {
        const access = await getPlanAccess(userId)
        quota = await checkAccountQuota({
          userId,
          isAdmin: req.auth?.type === 'admin' || access.isAdmin,
          maxAccounts: access.maxSocialAccounts,
          adding: plan.newKeys.length,
        })
      } catch (error) {
        await restoreSession()
        throw error
      }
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

      // Planeja todas as gravações antes de escrever: decrypt de todos os tokens.
      type PlannedWrite =
        | { kind: 'update'; existing: ISocialAccount; input: SaveOAuthAccountInput }
        | { kind: 'create'; newId: string; input: SaveOAuthAccountInput }

      let planned: PlannedWrite[]
      try {
        planned = selected.map((candidate) => {
          const existing = existingByKey.get(accountKey(candidate.platform, candidate.externalId)) ?? null
          const input: SaveOAuthAccountInput = {
            userId,
            platform: candidate.platform,
            externalId: candidate.externalId,
            username: candidate.username,
            accessToken: decryptToken(candidate.accessTokenEnc),
            tokenExpiresAt: candidate.tokenExpiresAt ?? null,
            metadata: candidate.metadata ?? {},
          }
          if (existing) return { kind: 'update', existing, input }
          return { kind: 'create', newId: uuidv4(), input }
        })
      } catch (error) {
        await restoreSession()
        throw error
      }

      const createdIds: string[] = []
      const snapshots: RestorableAccountSnapshot[] = []

      try {
        for (const operation of planned) {
          if (operation.kind === 'update') {
            // Snapshot antes de alterar para permitir rollback completo.
            snapshots.push(toRestorableSnapshot(operation.existing))
            const account = await updateOAuthAccount(operation.input, operation.existing.id)
            updated.push(account)
          } else {
            createdIds.push(operation.newId)
            const account = await createOAuthAccount(operation.input, operation.newId)
            connected.push(account)
          }
        }
      } catch (error) {
        await rollbackOAuthWrites({ userId, createdIds, snapshots })
        await restoreSession()
        if (isDuplicateKeyError(error)) {
          return sendError(
            res,
            409,
            'Uma das contas selecionadas acabou de ser conectada em outra conta do Comentou. Tente novamente.',
            { code: 'ACCOUNT_ALREADY_CONNECTED' },
          )
        }
        console.error('[oauth] complete falhou ao gravar contas; rollback aplicado:', {
          name: error instanceof Error ? error.name : 'UnknownError',
          code:
            typeof error === 'object' && error !== null && 'code' in error
              ? String((error as { code?: unknown }).code ?? '')
              : '',
        })
        throw error
      }

      // Best-effort (Unified Login): inscreve contas INSTAGRAM recém-criadas/
      // reconectadas nos webhooks da Meta. Libera o lock antes (não bloqueia
      // outras operações de conta) e falha nunca desfaz a conexão.
      if (lock) {
        await lock.release()
        lock = null
      }
      const subscriptionTargets = planned
        .filter((operation) => operation.input.platform === 'INSTAGRAM')
        .map((operation) => {
          const accountId = operation.kind === 'update' ? operation.existing.id : operation.newId
          const account =
            connected.find((item) => item.id === accountId) ??
            updated.find((item) => item.id === accountId) ??
            null
          return account
            ? {
                account,
                externalId: operation.input.externalId,
                accessToken: operation.input.accessToken,
              }
            : null
        })
        .filter(
          (
            item,
          ): item is {
            account: PublicSocialAccount
            externalId: string
            accessToken: string
          } => item !== null,
        )

      if (subscriptionTargets.length > 0) {
        await Promise.all(
          subscriptionTargets.map(async (target) => {
            const outcome = await subscribeInstagramWebhooksBestEffort({
              externalId: target.externalId,
              accessToken: target.accessToken,
              metadata: target.account.metadata,
            })
            target.account.metadata = outcome.metadata
            try {
              await tb_socialAccounts.updateOne(
                { id: target.account.id, userId },
                { $set: { metadata: outcome.metadata } },
              )
            } catch (error) {
              console.error('[oauth] falha ao salvar metadata de inscrição em webhooks:', {
                name: error instanceof Error ? error.name : 'UnknownError',
              })
            }
          }),
        )
      }

      return sendData(res, { connected, updated })
    } finally {
      if (lock) await lock.release()
    }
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
