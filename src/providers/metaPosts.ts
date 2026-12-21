import { env } from '../config/env.ts'
import {
  extractInstagramShortcodeFromPermalink,
  instagramShortcodeToMediaId,
  isPurePostId,
  parseFacebookPostUrl,
  parseInstagramShortcodeFromUrl,
  resolveFacebookPostId,
} from '../helpers/socialPostUrl.ts'

// ============================================================================
// Posts recentes e resolução de link/ID de post (Instagram/Facebook).
//
// Graph API oficial com token da conta; o token vai em `access_token` na
// query (exigência do GET da Graph API) e NUNCA é logado ou incluído em
// mensagens de erro. Erros viram mensagens amigáveis sanitizadas.
// ============================================================================

export type MetaPostsPlatform = 'INSTAGRAM' | 'FACEBOOK'
export type MetaPostsFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface MetaPostItem {
  id: string
  caption: string | null
  mediaType: string | null
  permalink: string | null
  thumbnailUrl: string | null
  timestamp: string | null
}

export interface MetaPostsResult {
  platform: MetaPostsPlatform
  posts: MetaPostItem[]
}

export interface MetaPostsOptions {
  fetchImpl?: MetaPostsFetch
  baseUrl?: string
  version?: string
}

export interface FetchAccountPostsInput extends MetaPostsOptions {
  platform: MetaPostsPlatform
  externalId: string
  accessToken: string
  /** Default 25; faixa 1..50. */
  limit?: number
}

export class MetaPostsError extends Error {
  readonly code: string
  readonly httpStatus: number | null

  constructor(message: string, code = 'META_POSTS_FETCH_FAILED', httpStatus: number | null = null) {
    super(message)
    this.name = 'MetaPostsError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

export class SocialPostResolveError extends Error {
  readonly status: number
  readonly code: string

  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'SocialPostResolveError'
    this.status = status
    this.code = code
  }
}

function graphUrl(baseUrl: string, version: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  const clean = path.startsWith('/') ? path : `/${path}`
  return `${base}/${version}${clean}`
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data = await response.json().catch(() => ({}))
  return asRecord(data) ?? {}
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

/** Item de `GET /{ig-user-id}/media`. */
export function parseInstagramMediaItem(raw: unknown): MetaPostItem | null {
  const record = asRecord(raw)
  if (!record) return null
  const id = text(record['id'])
  if (!id) return null
  return {
    id,
    caption: textOrNull(record['caption']),
    mediaType: textOrNull(record['media_type']),
    permalink: textOrNull(record['permalink']),
    thumbnailUrl: textOrNull(record['thumbnail_url']),
    timestamp: textOrNull(record['timestamp']),
  }
}

/** Item de `GET /{page-id}/posts`. */
export function parseFacebookPostItem(raw: unknown): MetaPostItem | null {
  const record = asRecord(raw)
  if (!record) return null
  const id = text(record['id'])
  if (!id) return null
  return {
    id,
    caption: textOrNull(record['message']),
    mediaType: null,
    permalink: textOrNull(record['permalink_url']),
    thumbnailUrl: null,
    timestamp: textOrNull(record['created_time']),
  }
}

function buildPostsUrl(input: {
  platform: MetaPostsPlatform
  externalId: string
  accessToken: string
  limit: number
  fields: string
  baseUrl: string
  version: string
}): URL {
  const path =
    input.platform === 'INSTAGRAM'
      ? `/${encodeURIComponent(input.externalId)}/media`
      : `/${encodeURIComponent(input.externalId)}/posts`
  const url = new URL(graphUrl(input.baseUrl, input.version, path))
  url.searchParams.set('fields', input.fields)
  url.searchParams.set('limit', String(input.limit))
  url.searchParams.set('access_token', input.accessToken)
  return url
}

async function fetchPaginatedPosts(input: {
  firstUrl: string
  parser: (raw: unknown) => MetaPostItem | null
  maxPages: number
  fetchImpl: MetaPostsFetch
  baseUrl: string
}): Promise<MetaPostItem[]> {
  const posts: MetaPostItem[] = []
  let nextUrl: string | null = input.firstUrl
  let fetched = 0

  while (nextUrl && fetched < input.maxPages) {
    let response: Response
    try {
      response = await input.fetchImpl(nextUrl, { signal: AbortSignal.timeout(10_000) })
    } catch {
      throw new MetaPostsError(
        'Não foi possível carregar os posts recentes da conta agora. Tente novamente em instantes.',
        'META_POSTS_FETCH_FAILED',
      )
    }

    const data = await readJson(response)
    fetched += 1
    if (!response.ok) {
      throw new MetaPostsError(
        'Não foi possível carregar os posts recentes desta conta. Verifique as permissões da conta e tente novamente.',
        'META_POSTS_FETCH_FAILED',
        response.status,
      )
    }

    const entries = Array.isArray(data['data']) ? data['data'] : []
    for (const entry of entries) {
      const post = input.parser(entry)
      if (post) posts.push(post)
    }

    const paging = asRecord(data['paging'])
    const next = paging?.['next']
    nextUrl =
      typeof next === 'string' && isTrustedPagingUrl(next, input.baseUrl) ? next : null
  }

  return posts
}

/** Lista posts recentes da conta (Instagram `/media` ou Facebook `/posts`). */
export async function fetchAccountPosts(input: FetchAccountPostsInput): Promise<MetaPostsResult> {
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch
  const rawLimit = input.limit ?? 25
  const limit = Math.min(50, Math.max(1, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 25)))

  const firstUrl = buildPostsUrl({
    platform: input.platform,
    externalId: input.externalId,
    accessToken: input.accessToken,
    limit,
    fields:
      input.platform === 'INSTAGRAM'
        ? 'id,caption,media_type,permalink,thumbnail_url,timestamp'
        : 'id,message,permalink_url,created_time',
    baseUrl,
    version,
  })

  const posts = await fetchPaginatedPosts({
    firstUrl: firstUrl.toString(),
    parser: input.platform === 'INSTAGRAM' ? parseInstagramMediaItem : parseFacebookPostItem,
    maxPages: 1,
    fetchImpl,
    baseUrl,
  })
  return { platform: input.platform, posts }
}

export interface FetchInstagramMediaForResolutionInput extends MetaPostsOptions {
  externalId: string
  accessToken: string
  maxPages?: number
}

/** Posts recentes do Instagram para casar permalink (paginado, host allowlist). */
export async function fetchInstagramMediaForResolution(
  input: FetchInstagramMediaForResolutionInput,
): Promise<MetaPostItem[]> {
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch
  const maxPages = Math.min(3, Math.max(1, Math.floor(input.maxPages ?? 2)))
  const firstUrl = buildPostsUrl({
    platform: 'INSTAGRAM',
    externalId: input.externalId,
    accessToken: input.accessToken,
    limit: 100,
    fields: 'id,permalink,caption,media_type,timestamp',
    baseUrl,
    version,
  })
  return fetchPaginatedPosts({
    firstUrl: firstUrl.toString(),
    parser: parseInstagramMediaItem,
    maxPages,
    fetchImpl,
    baseUrl,
  })
}

export interface FetchFacebookPostsForResolutionInput extends MetaPostsOptions {
  externalId: string
  accessToken: string
  maxPages?: number
}

/** Posts recentes da Página do Facebook para casar permalink/ID (paginado). */
export async function fetchFacebookPostsForResolution(
  input: FetchFacebookPostsForResolutionInput,
): Promise<MetaPostItem[]> {
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch
  const maxPages = Math.min(3, Math.max(1, Math.floor(input.maxPages ?? 2)))
  const firstUrl = buildPostsUrl({
    platform: 'FACEBOOK',
    externalId: input.externalId,
    accessToken: input.accessToken,
    limit: 100,
    fields: 'id,message,permalink_url,created_time',
    baseUrl,
    version,
  })
  return fetchPaginatedPosts({
    firstUrl: firstUrl.toString(),
    parser: parseFacebookPostItem,
    maxPages,
    fetchImpl,
    baseUrl,
  })
}

export interface ValidateInstagramMediaInput extends MetaPostsOptions {
  postId: string
  accessToken: string
}

/**
 * Valida um media ID do Instagram via `GET /{postId}?fields=id,permalink`.
 * Qualquer falha (404, 400, rede) retorna null (fallback decide POST_NOT_FOUND).
 */
export async function validateInstagramMediaById(
  input: ValidateInstagramMediaInput,
): Promise<{ id: string; permalink: string | null } | null> {
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch
  try {
    const url = new URL(graphUrl(baseUrl, version, `/${encodeURIComponent(input.postId)}`))
    url.searchParams.set('fields', 'id,permalink')
    url.searchParams.set('access_token', input.accessToken)
    const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(8_000) })
    if (!response.ok) return null
    const data = await readJson(response)
    const id = text(data['id'])
    if (!id) return null
    return { id, permalink: textOrNull(data['permalink']) }
  } catch {
    return null
  }
}

export type ResolvedPostMatchedBy = 'id' | 'permalink' | 'shortcode' | 'url'

export interface ResolvedMetaPost {
  postId: string
  matchedBy: ResolvedPostMatchedBy
  permalink?: string | null
  caption?: string | null
  mediaType?: string | null
  timestamp?: string | null
}

export interface ResolvePostInput extends MetaPostsOptions {
  platform: MetaPostsPlatform
  accountExternalId: string
  accessToken: string
  url: string
  maxPages?: number
}

function withPostDetails(post: MetaPostItem, matchedBy: ResolvedPostMatchedBy): ResolvedMetaPost {
  return {
    postId: post.id,
    matchedBy,
    permalink: post.permalink,
    caption: post.caption,
    mediaType: post.mediaType,
    timestamp: post.timestamp,
  }
}

async function resolveInstagramPost(input: ResolvePostInput): Promise<ResolvedMetaPost> {
  const rawUrl = input.url.trim()
  const parsed = parseInstagramShortcodeFromUrl(rawUrl)
  if (!parsed) {
    throw new SocialPostResolveError(
      'Link de post do Instagram inválido. Use um link de post/reel do Instagram ou informe o ID.',
      400,
      'INVALID_POST_URL',
    )
  }

  // a) Fonte principal: casar shortcode com o permalink dos posts recentes.
  try {
    const posts = await fetchInstagramMediaForResolution({
      externalId: input.accountExternalId,
      accessToken: input.accessToken,
      maxPages: input.maxPages ?? 2,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      ...(input.version ? { version: input.version } : {}),
    })
    const match = posts.find(
      (post) =>
        post.permalink !== null &&
        extractInstagramShortcodeFromPermalink(post.permalink) === parsed.shortcode,
    )
    if (match) return withPostDetails(match, 'permalink')
  } catch {
    // Falha ao listar posts recentes: segue para o fallback de shortcode.
  }

  // b) Fallback: shortcode → media ID + validação opcional na Graph API.
  const mediaId = instagramShortcodeToMediaId(parsed.shortcode)
  if (mediaId) {
    const validated = await validateInstagramMediaById({
      postId: mediaId,
      accessToken: input.accessToken,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      ...(input.version ? { version: input.version } : {}),
    })
    if (validated) {
      return {
        postId: validated.id || mediaId,
        matchedBy: 'shortcode',
        permalink: validated.permalink,
      }
    }
  }

  throw new SocialPostResolveError(
    'Não consegui identificar o post por esse link. Use o ID do post ou selecione um dos posts recentes.',
    422,
    'POST_NOT_FOUND',
  )
}

async function resolveFacebookPost(input: ResolvePostInput): Promise<ResolvedMetaPost> {
  const rawUrl = input.url.trim()
  const parts = parseFacebookPostUrl(rawUrl)
  if (!parts) {
    throw new SocialPostResolveError(
      'Link de post do Facebook inválido. Use um link de post da sua Página ou informe o ID.',
      400,
      'INVALID_POST_URL',
    )
  }
  const candidateId = resolveFacebookPostId(parts, input.accountExternalId)

  let posts: MetaPostItem[] = []
  try {
    posts = await fetchFacebookPostsForResolution({
      externalId: input.accountExternalId,
      accessToken: input.accessToken,
      maxPages: input.maxPages ?? 2,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      ...(input.version ? { version: input.version } : {}),
    })
  } catch {
    // Sem permissão/instabilidade no Facebook: não quebra; usa o fallback da URL.
    posts = []
  }

  const normalizedInput = rawUrl.replace(/\/+$/, '')
  const match = posts.find((post) => {
    if (candidateId && (post.id === candidateId || post.id === parts.rawPostId)) return true
    if (post.permalink && post.permalink.replace(/\/+$/, '') === normalizedInput) return true
    if (post.permalink && candidateId) {
      const postParts = parseFacebookPostUrl(post.permalink)
      if (postParts && resolveFacebookPostId(postParts, input.accountExternalId) === candidateId) {
        return true
      }
    }
    return false
  })
  if (match) return withPostDetails(match, 'permalink')

  if (candidateId) {
    return { postId: candidateId, matchedBy: 'url' }
  }

  throw new SocialPostResolveError(
    'Não consegui identificar o post do Facebook por esse link. Use o ID do post ou selecione um dos posts recentes.',
    422,
    'POST_NOT_FOUND',
  )
}

/** Resolve um link de post (ou ID puro) para o ID externo usado pelo webhook. */
export async function resolveSocialPost(input: ResolvePostInput): Promise<ResolvedMetaPost> {
  const raw = input.url.trim()
  if (!raw) {
    throw new SocialPostResolveError('Informe o link ou ID do post.', 400, 'INVALID_POST_URL')
  }
  if (isPurePostId(raw)) {
    return { postId: raw, matchedBy: 'id' }
  }
  if (input.platform === 'INSTAGRAM') return resolveInstagramPost(input)
  return resolveFacebookPost(input)
}
