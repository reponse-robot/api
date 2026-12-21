import { env, isProduction } from '../config/env.ts'

/**
 * Provider do fluxo OAuth oficial da Meta (Facebook Login for Business com
 * `config_id` e/ou escopos; inclui descoberta de Páginas e Instagram
 * Professional vinculado).
 *
 * Segurança: URLs com `client_secret`, `code` ou tokens nunca entram em
 * mensagens de erro nem em logs. As funções aceitam `fetchImpl` e parâmetros
 * explícitos para serem testáveis sem acessar a Meta de verdade.
 */
export class MetaOAuthError extends Error {
  readonly step: string
  readonly httpStatus: number | null
  readonly metaCode: number | null

  constructor(message: string, step: string, httpStatus: number | null = null, metaCode: number | null = null) {
    super(message)
    this.name = 'MetaOAuthError'
    this.step = step
    this.httpStatus = httpStatus
    this.metaCode = metaCode
  }
}

export type MetaOAuthPlatform = 'INSTAGRAM' | 'FACEBOOK'
export type MetaOAuthFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface MetaOAuthConfig {
  appId: string
  appSecret: string
  redirectUri: string
  configId: string
  scopes: string
  version: string
  baseUrl: string
  dialogBaseUrl: string
}

export interface MetaOAuthStatus {
  enabled: boolean
  hasConfigId: boolean
  /** Nomes das variáveis ausentes (nunca valores). */
  missing: string[]
}

export function getMetaOAuthConfig(): MetaOAuthConfig {
  return {
    appId: env.META_APP_ID,
    appSecret: env.META_APP_SECRET,
    redirectUri: env.META_OAUTH_REDIRECT_URI,
    configId: env.META_LOGIN_CONFIG_ID,
    scopes: env.META_OAUTH_SCOPES,
    version: env.META_GRAPH_VERSION,
    baseUrl: env.META_GRAPH_BASE_URL,
    dialogBaseUrl: 'https://www.facebook.com',
  }
}

/**
 * Valida o redirect URI do OAuth: sempre HTTPS em produção; em desenvolvimento
 * aceita HTTP apenas em localhost/127.0.0.1 (nunca gera URL com localhost em
 * produção). Rejeita URL malformada ou com fragmento.
 */
export function isValidOAuthRedirectUri(
  redirectUri: string,
  options: { production?: boolean } = {},
): boolean {
  const raw = (redirectUri || '').trim()
  if (!raw) return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.hash) return false
  if (parsed.protocol === 'https:') return true
  const production = options.production ?? isProduction
  if (production) return false
  if (parsed.protocol !== 'http:') return false
  return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
}

export interface GetMetaOAuthStatusOptions {
  /** Sobrescreve a detecção de produção (testes). */
  production?: boolean
}

/**
 * OAuth só fica disponível com App ID, App Secret e redirect URI válido
 * (HTTPS em produção; HTTP localhost apenas em desenvolvimento).
 */
export function getMetaOAuthStatus(
  config: MetaOAuthConfig = getMetaOAuthConfig(),
  options: GetMetaOAuthStatusOptions = {},
): MetaOAuthStatus {
  const production = options.production ?? isProduction
  const missing: string[] = []
  if (!config.appId) missing.push('META_APP_ID')
  if (!config.appSecret) missing.push('META_APP_SECRET')
  if (!config.redirectUri || !isValidOAuthRedirectUri(config.redirectUri, { production })) {
    missing.push('META_OAUTH_REDIRECT_URI')
  }
  if (!config.configId && !config.scopes) missing.push('META_LOGIN_CONFIG_ID/META_OAUTH_SCOPES')
  return { enabled: missing.length === 0, hasConfigId: Boolean(config.configId), missing }
}

export interface BuildOAuthUrlInput {
  appId: string
  redirectUri: string
  state: string
  /** Config ID do Login for Business / Unified Login (tem prioridade sobre scopes). */
  configId?: string
  /** Escopos separados por vírgula, usados quando não há `configId`. */
  scopes?: string
  version: string
  dialogBaseUrl?: string
}

/** Monta a URL do diálogo OAuth da Meta. */
export function buildOAuthUrl(input: BuildOAuthUrlInput): string {
  const base = (input.dialogBaseUrl ?? 'https://www.facebook.com').replace(/\/+$/, '')
  const params = new URLSearchParams({
    client_id: input.appId,
    redirect_uri: input.redirectUri,
    state: input.state,
    response_type: 'code',
  })

  const configId = (input.configId ?? '').trim()
  if (configId) {
    params.set('config_id', configId)
  } else {
    const scope = (input.scopes ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .join(',')
    if (scope) params.set('scope', scope)
  }

  return `${base}/${encodeURIComponent(input.version)}/dialog/oauth?${params.toString()}`
}

function graphUrl(baseUrl: string, version: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  const clean = path.startsWith('/') ? path : `/${path}`
  return `${base}/${version}${clean}`
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data = await response.json().catch(() => ({}))
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
}

function metaErrorCode(data: Record<string, unknown>): number | null {
  const error = data['error']
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null
  const code = (error as Record<string, unknown>)['code']
  return typeof code === 'number' && Number.isFinite(code) ? code : null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export interface TokenResult {
  accessToken: string
  expiresIn: number | null
}

export interface ExchangeCodeInput {
  code: string
  appId: string
  appSecret: string
  redirectUri: string
  version?: string
  baseUrl?: string
  fetchImpl?: MetaOAuthFetch
}

/** Troca o `code` do callback por um token de usuário (curta duração). */
export async function exchangeCodeForToken(input: ExchangeCodeInput): Promise<TokenResult> {
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch

  const url = new URL(graphUrl(baseUrl, version, '/oauth/access_token'))
  url.searchParams.set('client_id', input.appId)
  url.searchParams.set('client_secret', input.appSecret)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('code', input.code)

  let response: Response
  try {
    response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(15_000) })
  } catch {
    throw new MetaOAuthError('Não foi possível falar com a Meta agora. Tente novamente em instantes.', 'token_exchange')
  }

  const data = await readJson(response)
  if (!response.ok) {
    throw new MetaOAuthError(
      'Não foi possível concluir a autorização com a Meta. Tente novamente.',
      'token_exchange',
      response.status,
      metaErrorCode(data),
    )
  }

  const accessToken = text(data['access_token'])
  if (!accessToken) {
    throw new MetaOAuthError(
      'A Meta não retornou um token de acesso válido. Tente novamente.',
      'token_exchange',
      response.status,
    )
  }
  return { accessToken, expiresIn: numberOrNull(data['expires_in']) }
}

export interface ExchangeLongLivedInput {
  accessToken: string
  appId: string
  appSecret: string
  version?: string
  baseUrl?: string
  fetchImpl?: MetaOAuthFetch
  now?: number
}

export interface LongLivedTokenResult extends TokenResult {
  expiresAt: Date | null
}

/** Troca o token de usuário por um token de longa duração (~60 dias). */
export async function exchangeForLongLivedToken(input: ExchangeLongLivedInput): Promise<LongLivedTokenResult> {
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch
  const now = input.now ?? Date.now()

  const url = new URL(graphUrl(baseUrl, version, '/oauth/access_token'))
  url.searchParams.set('grant_type', 'fb_exchange_token')
  url.searchParams.set('client_id', input.appId)
  url.searchParams.set('client_secret', input.appSecret)
  url.searchParams.set('fb_exchange_token', input.accessToken)

  let response: Response
  try {
    response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(15_000) })
  } catch {
    throw new MetaOAuthError('Não foi possível falar com a Meta agora. Tente novamente em instantes.', 'long_lived_token')
  }

  const data = await readJson(response)
  if (!response.ok) {
    throw new MetaOAuthError(
      'Não foi possível gerar o token de longa duração da Meta. Tente novamente.',
      'long_lived_token',
      response.status,
      metaErrorCode(data),
    )
  }

  const accessToken = text(data['access_token'])
  if (!accessToken) {
    throw new MetaOAuthError(
      'A Meta não retornou um token de longa duração válido. Tente novamente.',
      'long_lived_token',
      response.status,
    )
  }
  const expiresIn = numberOrNull(data['expires_in'])
  const expiresAt = expiresIn !== null && expiresIn > 0 ? new Date(now + expiresIn * 1000) : null
  return { accessToken, expiresIn, expiresAt }
}

export interface ExchangeCodeForUsableTokenInput extends ExchangeCodeInput {
  /** Relógio injetável para testes (cálculo de expiração). */
  now?: number
  /** Quando true, não tenta `fb_exchange_token` (usa o token original do code). */
  skipLongLivedExchange?: boolean
}

export interface UsableTokenResult extends LongLivedTokenResult {
  /** true quando o token final é o próprio token retornado pelo `code`. */
  usedOriginalToken: boolean
  /** true quando `fb_exchange_token` foi tentado e falhou (seguiu com o original). */
  longLivedExchangeFailed: boolean
}

/**
 * Fluxo de token compatível com Instagram API with Unified Login e com o
 * Login clássico:
 *
 * - troca o `code` por token em `/oauth/access_token`;
 * - se o token já vier sem expiração (Business Integration System User Access
 *   Token — `expires_in` ausente ou <= 0), NÃO tenta `fb_exchange_token`: ele
 *   já é utilizável e não expira;
 * - caso contrário tenta `fb_exchange_token` (token de usuário de longa
 *   duração) e, se o exchange falhar por qualquer motivo, segue com o token
 *   original do `code` (com `expiresAt` calculado a partir de `expires_in`,
 *   quando presente) em vez de abortar o OAuth.
 */
export async function exchangeCodeForUsableToken(
  input: ExchangeCodeForUsableTokenInput,
): Promise<UsableTokenResult> {
  const original = await exchangeCodeForToken(input)
  const now = input.now ?? Date.now()
  const originalExpiresAt =
    original.expiresIn !== null && original.expiresIn > 0
      ? new Date(now + original.expiresIn * 1000)
      : null

  if (original.expiresIn === null || original.expiresIn <= 0 || input.skipLongLivedExchange) {
    return {
      accessToken: original.accessToken,
      expiresIn: original.expiresIn,
      expiresAt: originalExpiresAt,
      usedOriginalToken: true,
      longLivedExchangeFailed: false,
    }
  }

  try {
    const longLived = await exchangeForLongLivedToken({
      accessToken: original.accessToken,
      appId: input.appId,
      appSecret: input.appSecret,
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      now,
    })
    return {
      accessToken: longLived.accessToken,
      expiresIn: longLived.expiresIn,
      expiresAt: longLived.expiresAt,
      usedOriginalToken: false,
      longLivedExchangeFailed: false,
    }
  } catch {
    return {
      accessToken: original.accessToken,
      expiresIn: original.expiresIn,
      expiresAt: originalExpiresAt,
      usedOriginalToken: true,
      longLivedExchangeFailed: true,
    }
  }
}

export type MetaInstagramSource = 'unified_login' | 'instagram_accounts'

export interface MetaInstagramData {
  id: string
  username: string
  name: string
  accessToken: string
  /** Origem do item: `unified_login` = `/me/assigned_instagram_accounts`. */
  source?: MetaInstagramSource | undefined
}

export interface MetaPageData {
  id: string
  name: string
  accessToken: string
  instagram: MetaInstagramData | null
}

function parseInstagram(
  raw: unknown,
  options: { tokenOverride?: string; source?: MetaInstagramSource } = {},
): MetaInstagramData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const id = text(record['id'])
  if (!id) return null
  return {
    id,
    username: text(record['username']),
    name: text(record['name']),
    accessToken: options.tokenOverride ?? text(record['access_token']),
    ...(options.source ? { source: options.source } : {}),
  }
}

function parsePage(raw: unknown): MetaPageData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const id = text(record['id'])
  if (!id) return null
  const name = text(record['name'])
  return {
    id,
    name: name || `Página ${id}`,
    accessToken: text(record['access_token']),
    instagram: parseInstagram(record['instagram_business_account']),
  }
}

function isTrustedPagingUrl(candidate: string, baseUrl: string): boolean {
  try {
    const next = new URL(candidate)
    const base = new URL(baseUrl)
    if (next.origin !== base.origin) return false
    if (base.protocol === 'https:' && next.protocol !== 'https:') return false
    return true
  } catch {
    return false
  }
}

export interface MetaAssetsOptions {
  version?: string
  baseUrl?: string
  fetchImpl?: MetaOAuthFetch
  /** Máximo de páginas de paginação seguidas em `/me/accounts` (padrão 5). */
  maxPages?: number
}

/** Lista as Páginas do Facebook do usuário (e o IG Professional vinculado). */
export async function fetchMetaPages(userToken: string, options: MetaAssetsOptions = {}): Promise<MetaPageData[]> {
  const version = options.version ?? env.META_GRAPH_VERSION
  const baseUrl = options.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = options.fetchImpl ?? fetch
  const maxPages = options.maxPages ?? 5

  const first = new URL(graphUrl(baseUrl, version, '/me/accounts'))
  first.searchParams.set('fields', 'id,name,access_token,instagram_business_account{id,username,name}')
  first.searchParams.set('limit', '100')
  first.searchParams.set('access_token', userToken)

  const pages: MetaPageData[] = []
  let nextUrl: string | null = first.toString()
  let fetched = 0

  while (nextUrl && fetched < maxPages) {
    let response: Response
    try {
      response = await fetchImpl(nextUrl, { signal: AbortSignal.timeout(15_000) })
    } catch {
      throw new MetaOAuthError('Não foi possível falar com a Meta agora. Tente novamente em instantes.', 'list_pages')
    }

    const data = await readJson(response)
    fetched += 1
    if (!response.ok) {
      throw new MetaOAuthError(
        'Não foi possível listar suas Páginas do Facebook. Verifique as permissões concedidas e tente novamente.',
        'list_pages',
        response.status,
        metaErrorCode(data),
      )
    }

    const entries = Array.isArray(data['data']) ? data['data'] : []
    for (const entry of entries) {
      const page = parsePage(entry)
      if (page) pages.push(page)
    }

    const paging = data['paging']
    const next =
      paging && typeof paging === 'object' && !Array.isArray(paging)
        ? (paging as Record<string, unknown>)['next']
        : undefined
    nextUrl = typeof next === 'string' && isTrustedPagingUrl(next, baseUrl) ? next : null
  }

  return pages
}

/**
 * Fonte PRINCIPAL de contas Instagram no Instagram API with Unified Login:
 * `GET /me/assigned_instagram_accounts?fields=id,username,name&limit=100`
 * paginado (allowlist de host igual a `fetchMetaPages`). O `/me` representa o
 * system user; o token retornado para todas as contas é o próprio token do
 * system user (o mesmo cobre várias contas IG compartilhadas).
 *
 * Erros viram `MetaOAuthError` com passo `list_assigned_instagram` (sem token
 * em mensagem/log); paginação fora do host confiável é ignorada.
 */
export async function fetchAssignedInstagramAccounts(
  userToken: string,
  options: MetaAssetsOptions = {},
): Promise<MetaInstagramData[]> {
  const version = options.version ?? env.META_GRAPH_VERSION
  const baseUrl = options.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = options.fetchImpl ?? fetch
  const maxPages = options.maxPages ?? 5

  const first = new URL(graphUrl(baseUrl, version, '/me/assigned_instagram_accounts'))
  first.searchParams.set('fields', 'id,username,name')
  first.searchParams.set('limit', '100')
  first.searchParams.set('access_token', userToken)

  const accounts: MetaInstagramData[] = []
  let nextUrl: string | null = first.toString()
  let fetched = 0

  while (nextUrl && fetched < maxPages) {
    let response: Response
    try {
      response = await fetchImpl(nextUrl, { signal: AbortSignal.timeout(15_000) })
    } catch {
      throw new MetaOAuthError(
        'Não foi possível falar com a Meta agora. Tente novamente em instantes.',
        'list_assigned_instagram',
      )
    }

    const data = await readJson(response)
    fetched += 1
    if (!response.ok) {
      throw new MetaOAuthError(
        'Não foi possível listar as contas Instagram autorizadas. Verifique as permissões concedidas e tente novamente.',
        'list_assigned_instagram',
        response.status,
        metaErrorCode(data),
      )
    }

    const entries = Array.isArray(data['data']) ? data['data'] : []
    for (const entry of entries) {
      const account = parseInstagram(entry, {
        tokenOverride: userToken,
        source: 'unified_login',
      })
      if (account) accounts.push(account)
    }

    const paging = data['paging']
    const next =
      paging && typeof paging === 'object' && !Array.isArray(paging)
        ? (paging as Record<string, unknown>)['next']
        : undefined
    nextUrl = typeof next === 'string' && isTrustedPagingUrl(next, baseUrl) ? next : null
  }

  return accounts
}

/**
 * Opcional (Unified Login): descobre o `client_business_id` do system user via
 * `GET /me?fields=client_business_id`. Tolerante: qualquer falha retorna null.
 */
export async function fetchClientBusinessId(
  userToken: string,
  options: MetaAssetsOptions = {},
): Promise<string | null> {
  const version = options.version ?? env.META_GRAPH_VERSION
  const baseUrl = options.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = options.fetchImpl ?? fetch
  try {
    const url = new URL(graphUrl(baseUrl, version, '/me'))
    url.searchParams.set('fields', 'client_business_id')
    url.searchParams.set('access_token', userToken)
    const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return null
    const data = await readJson(response)
    const raw = data['client_business_id']
    if (typeof raw === 'string') return raw.trim() || null
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
    return null
  } catch {
    return null
  }
}

/**
 * Fallback legado e tolerante (`/me/instagram_accounts`). Qualquer erro
 * (rede, 400, 404, endpoint inexistente) é ignorado e retorna lista vazia.
 */
export async function fetchInstagramAccounts(
  userToken: string,
  options: MetaAssetsOptions = {},
): Promise<MetaInstagramData[]> {
  const version = options.version ?? env.META_GRAPH_VERSION
  const baseUrl = options.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = options.fetchImpl ?? fetch

  try {
    const url = new URL(graphUrl(baseUrl, version, '/me/instagram_accounts'))
    url.searchParams.set('fields', 'id,username,name,access_token')
    url.searchParams.set('limit', '100')
    url.searchParams.set('access_token', userToken)
    const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return []
    const data = await readJson(response)
    const entries = Array.isArray(data['data']) ? data['data'] : []
    const accounts: MetaInstagramData[] = []
    for (const entry of entries) {
      const account = parseInstagram(entry)
      if (account) accounts.push(account)
    }
    return accounts
  } catch {
    return []
  }
}

export interface MetaOAuthCandidate {
  /** Chave estável `${platform}:${externalId}` usada na seleção do front. */
  key: string
  platform: MetaOAuthPlatform
  externalId: string
  username: string
  name: string
  pageId: string | null
  pageName: string | null
  accessToken: string
  tokenExpiresAt: Date | null
  metadata: Record<string, unknown>
}

function cleanUsername(value: string): string {
  return value.trim().replace(/^@+/, '')
}

export interface NormalizeCandidatesInput {
  pages: MetaPageData[]
  instagramAccounts?: MetaInstagramData[]
  tokenExpiresAt?: Date | null
  /** `client_business_id` opcional do system user (Unified Login). */
  clientBusinessId?: string | null
}

/**
 * Normaliza Páginas e contas Instagram Professional em candidatos de conta
 * social compatíveis com `tb_socialAccounts` (sem duplicar `(platform, externalId)`).
 */
export function normalizeMetaCandidates(input: NormalizeCandidatesInput): MetaOAuthCandidate[] {
  const tokenExpiresAt = input.tokenExpiresAt ?? null
  const candidates: MetaOAuthCandidate[] = []
  const seen = new Set<string>()

  const add = (candidate: MetaOAuthCandidate): void => {
    if (!candidate.accessToken || seen.has(candidate.key)) return
    seen.add(candidate.key)
    candidates.push(candidate)
  }

  for (const page of input.pages) {
    if (page.accessToken) {
      add({
        key: `FACEBOOK:${page.id}`,
        platform: 'FACEBOOK',
        externalId: page.id,
        username: page.name,
        name: page.name,
        pageId: page.id,
        pageName: page.name,
        accessToken: page.accessToken,
        tokenExpiresAt,
        metadata: { source: 'oauth', oauth: true, pageId: page.id, pageName: page.name },
      })
    }

    const instagram = page.instagram
    if (instagram) {
      // O token da Página é o que a Graph API usa para comentários/DMs do IG vinculado.
      const token = page.accessToken || instagram.accessToken
      if (token) {
        const username = cleanUsername(instagram.username || instagram.name || page.name)
        const name = (instagram.name || username || page.name).trim()
        add({
          key: `INSTAGRAM:${instagram.id}`,
          platform: 'INSTAGRAM',
          externalId: instagram.id,
          username,
          name,
          pageId: page.id,
          pageName: page.name,
          accessToken: token,
          tokenExpiresAt,
          metadata: {
            source: 'oauth',
            oauth: true,
            pageId: page.id,
            pageName: page.name,
            instagramBusinessId: instagram.id,
          },
        })
      }
    }
  }

  const clientBusinessId = input.clientBusinessId?.trim() || null
  for (const instagram of input.instagramAccounts ?? []) {
    const key = `INSTAGRAM:${instagram.id}`
    // Conta já vinculada a uma Página tem prioridade (token da Página + pageId).
    if (seen.has(key) || !instagram.accessToken) continue
    const username = cleanUsername(instagram.username || instagram.name || instagram.id)
    const name = (instagram.name || username || instagram.id).trim()
    if (instagram.source === 'unified_login') {
      add({
        key,
        platform: 'INSTAGRAM',
        externalId: instagram.id,
        username,
        name,
        pageId: null,
        pageName: null,
        accessToken: instagram.accessToken,
        tokenExpiresAt,
        metadata: {
          source: 'unified_login',
          oauth: true,
          instagramBusinessId: instagram.id,
          ...(clientBusinessId ? { clientBusinessId } : {}),
        },
      })
      continue
    }
    add({
      key,
      platform: 'INSTAGRAM',
      externalId: instagram.id,
      username,
      name,
      pageId: null,
      pageName: null,
      accessToken: instagram.accessToken,
      tokenExpiresAt,
      metadata: {
        source: 'oauth',
        oauth: true,
        pageId: null,
        pageName: null,
        instagramBusinessId: instagram.id,
      },
    })
  }

  return candidates
}

/**
 * Descobre Páginas + contas Instagram do usuário autorizado.
 *
 * Unified Login: `/me/assigned_instagram_accounts` é a fonte principal (o
 * system user pode não ter permissões de Página e `/me/accounts` vir vazio).
 * Mantém `/me/accounts` (Páginas + IG vinculado) quando disponível e usa o
 * legado `/me/instagram_accounts` como fallback tolerante apenas quando o
 * endpoint novo não retorna contas. Se `/me/accounts` falhar mas o endpoint
 * novo trouxer contas, o fluxo continua (não quebra o Unified Login).
 */
export async function discoverMetaAssets(
  userToken: string,
  options: MetaAssetsOptions & { tokenExpiresAt?: Date | null } = {},
): Promise<MetaOAuthCandidate[]> {
  const [pagesSettled, assignedSettled] = await Promise.allSettled([
    fetchMetaPages(userToken, options),
    fetchAssignedInstagramAccounts(userToken, options),
  ])
  const pagesError = pagesSettled.status === 'rejected' ? pagesSettled.reason : null
  const pages = pagesSettled.status === 'fulfilled' ? pagesSettled.value : []
  const assignedAccounts = assignedSettled.status === 'fulfilled' ? assignedSettled.value : []

  let legacyAccounts: MetaInstagramData[] = []
  if (assignedAccounts.length === 0) {
    legacyAccounts = await fetchInstagramAccounts(userToken, options)
  }
  const instagramAccounts = assignedAccounts.length > 0 ? assignedAccounts : legacyAccounts

  // Sem contas Instagram utilizáveis, erro em /me/accounts é propagado
  // (comportamento anterior). Com contas via Unified Login, segue o fluxo.
  if (pagesError && instagramAccounts.length === 0) throw pagesError

  let clientBusinessId: string | null = null
  if (assignedAccounts.length > 0) {
    clientBusinessId = await fetchClientBusinessId(userToken, options)
  }

  const normalized: NormalizeCandidatesInput = { pages, instagramAccounts }
  if (clientBusinessId) normalized.clientBusinessId = clientBusinessId
  if (options.tokenExpiresAt !== undefined) normalized.tokenExpiresAt = options.tokenExpiresAt
  return normalizeMetaCandidates(normalized)
}

export interface SubscribeInstagramWebhooksInput {
  /** ID do usuário Instagram Business (`ig-user-id`). */
  accountId: string
  accessToken: string
  /** Campos assinados; default `comments,messages`. */
  fields?: string
  fetchImpl?: MetaOAuthFetch
  baseUrl?: string
  version?: string
}

export interface SubscribeInstagramWebhooksResult {
  ok: true
  subscribedFields: string
}

/**
 * Inscreve a conta Instagram nos webhooks do app:
 * `POST /<versão>/<ig-user-id>/subscribed_apps` com
 * `subscribed_fields` (default `comments,messages`) e `access_token` no corpo
 * `application/x-www-form-urlencoded`.
 *
 * Segurança: o token vai SOMENTE no corpo (nunca na URL, mensagem de erro ou
 * log). Timeout curto de 8s; erros viram `MetaOAuthError` com passo
 * `subscribe_webhooks` e mensagem amigável sanitizada.
 */
export async function subscribeInstagramWebhooks(
  input: SubscribeInstagramWebhooksInput,
): Promise<SubscribeInstagramWebhooksResult> {
  const accountId = input.accountId.trim()
  const accessToken = input.accessToken.trim()
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch

  if (!accountId || !accessToken) {
    throw new MetaOAuthError(
      'Não foi possível inscrever a conta nos webhooks da Meta: dados da conta incompletos.',
      'subscribe_webhooks',
    )
  }

  const fields =
    (input.fields ?? 'comments,messages')
      .split(',')
      .map((field) => field.trim())
      .filter(Boolean)
      .join(',') || 'comments,messages'

  const url = graphUrl(baseUrl, version, `/${encodeURIComponent(accountId)}/subscribed_apps`)
  const body = new URLSearchParams()
  body.set('subscribed_fields', fields)
  body.set('access_token', accessToken)

  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(8_000),
    })
  } catch {
    throw new MetaOAuthError(
      'Não foi possível falar com a Meta agora para inscrever a conta nos webhooks. Tente novamente em instantes.',
      'subscribe_webhooks',
    )
  }

  const data = await readJson(response)
  if (!response.ok || data['success'] !== true) {
    throw new MetaOAuthError(
      'Não foi possível inscrever a conta nos webhooks da Meta. Verifique as permissões da conta e tente novamente.',
      'subscribe_webhooks',
      response.ok ? null : response.status,
      metaErrorCode(data),
    )
  }

  return { ok: true, subscribedFields: fields }
}
