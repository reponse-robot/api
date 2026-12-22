import { env } from '../config/env.ts'

// ============================================================================
// Leitura de comentários via Graph API (fallback de polling).
//
// Usada quando o webhook da Meta não entrega os eventos (ex.: app ainda em
// modo Desenvolvimento). O token vai em `access_token` na query (exigência
// do GET da Graph API) e nunca é logado nem incluído em mensagens de erro.
// ============================================================================

export type MetaCommentsPlatform = 'INSTAGRAM' | 'FACEBOOK'
export type MetaCommentsFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface MetaCommentItem {
  id: string
  text: string
  timestamp: Date | null
  timestampRaw: string | null
  fromId: string
  fromUsername: string
  parentId: string | null
  mediaId: string
}

export interface MetaCommentsOptions {
  fetchImpl?: MetaCommentsFetch
  baseUrl?: string
  version?: string
}

export class MetaCommentsError extends Error {
  readonly status: number | null
  readonly metaCode: number | null

  constructor(message: string, status: number | null = null, metaCode: number | null = null) {
    super(message)
    this.name = 'MetaCommentsError'
    this.status = status
    this.metaCode = metaCode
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

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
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

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data = await response.json().catch(() => ({}))
  return asRecord(data) ?? {}
}

/** `GET /{ig-media-id}/comments` — item cru de comentário do Instagram. */
export function parseInstagramCommentItem(raw: unknown, mediaId: string): MetaCommentItem | null {
  const record = asRecord(raw)
  if (!record) return null
  const id = text(record['id'])
  if (!id) return null
  const from = asRecord(record['from'])
  const fromId = text(from?.['id'])
  const fromUsername = text(from?.['username']) || text(record['username'])
  const timestampRaw = textOrNull(record['timestamp'])
  return {
    id,
    text: text(record['text']),
    timestamp: parseDate(timestampRaw),
    timestampRaw,
    fromId,
    fromUsername,
    parentId: textOrNull(record['parent_id']),
    mediaId,
  }
}

/** `GET /{post-id}/comments` — item cru de comentário do Facebook. */
export function parseFacebookCommentItem(raw: unknown, postId: string): MetaCommentItem | null {
  const record = asRecord(raw)
  if (!record) return null
  const id = text(record['id'])
  if (!id) return null
  const from = asRecord(record['from'])
  const fromId = text(from?.['id'])
  const fromUsername = text(from?.['name']) || text(record['username'])
  const timestampRaw = textOrNull(record['created_time'])
  return {
    id,
    text: text(record['message']),
    timestamp: parseDate(timestampRaw),
    timestampRaw,
    fromId,
    fromUsername,
    parentId: textOrNull(record['parent_id']),
    mediaId: postId,
  }
}

export interface ParsedCommentsPage {
  comments: MetaCommentItem[]
  nextUrl: string | null
}

export function parseCommentsPage(
  platform: MetaCommentsPlatform,
  data: Record<string, unknown>,
  mediaId: string,
  baseUrl: string,
): ParsedCommentsPage {
  const entries = Array.isArray(data['data']) ? data['data'] : []
  const parser =
    platform === 'INSTAGRAM'
      ? (raw: unknown) => parseInstagramCommentItem(raw, mediaId)
      : (raw: unknown) => parseFacebookCommentItem(raw, mediaId)
  const comments: MetaCommentItem[] = []
  for (const entry of entries) {
    const parsed = parser(entry)
    if (parsed) comments.push(parsed)
  }
  const paging = asRecord(data['paging'])
  const next = paging?.['next']
  const nextUrl = typeof next === 'string' && isTrustedPagingUrl(next, baseUrl) ? next : null
  return { comments, nextUrl }
}

async function fetchCommentsPage(input: {
  url: string
  platform: MetaCommentsPlatform
  mediaId: string
  baseUrl: string
  fetchImpl: MetaCommentsFetch
}): Promise<ParsedCommentsPage> {
  let response: Response
  try {
    response = await input.fetchImpl(input.url, { signal: AbortSignal.timeout(10_000) })
  } catch {
    throw new MetaCommentsError('Não foi possível carregar os comentários agora. Tente novamente em instantes.')
  }
  const data = await readJson(response)
  if (!response.ok) {
    const error = asRecord(data['error'])
    const message =
      text(error?.['message']) || 'Não foi possível carregar os comentários desta conta.'
    const code = typeof error?.['code'] === 'number' ? error['code'] : null
    throw new MetaCommentsError(message, response.status, code)
  }
  return parseCommentsPage(input.platform, data, input.mediaId, input.baseUrl)
}

export interface FetchMediaCommentsInput extends MetaCommentsOptions {
  platform: MetaCommentsPlatform
  mediaId: string
  accessToken: string
  /** Default 2 (2 páginas × 50 comentários). Faixa 1..10. */
  maxPages?: number
}

/** Lista comentários de um post (Instagram `/comments` / Facebook `/comments`). */
export async function fetchMediaComments(input: FetchMediaCommentsInput): Promise<MetaCommentItem[]> {
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch
  const rawPages = input.maxPages ?? 2
  const maxPages = Math.min(10, Math.max(1, Math.floor(Number.isFinite(rawPages) ? rawPages : 2)))

  const url = new URL(
    graphUrl(
      baseUrl,
      version,
      `/${encodeURIComponent(input.mediaId)}/comments`,
    ),
  )
  url.searchParams.set(
    'fields',
    input.platform === 'INSTAGRAM'
      ? 'id,text,timestamp,from,username,parent_id'
      : 'id,message,created_time,from,parent_id',
  )
  url.searchParams.set('limit', '50')
  url.searchParams.set('access_token', input.accessToken)

  const comments: MetaCommentItem[] = []
  let nextUrl: string | null = url.toString()
  let fetched = 0
  while (nextUrl && fetched < maxPages) {
    const page = await fetchCommentsPage({
      url: nextUrl,
      platform: input.platform,
      mediaId: input.mediaId,
      baseUrl,
      fetchImpl,
    })
    comments.push(...page.comments)
    nextUrl = page.nextUrl
    fetched += 1
  }
  return comments
}

export interface FetchRecentMediaIdsInput extends MetaCommentsOptions {
  platform: MetaCommentsPlatform
  externalId: string
  accessToken: string
  /** Default 25; faixa 1..50. */
  limit?: number
}

/** Lista IDs dos posts recentes da conta (Instagram `/media` / Facebook `/posts`). */
export async function fetchRecentMediaIds(input: FetchRecentMediaIdsInput): Promise<string[]> {
  const version = input.version ?? env.META_GRAPH_VERSION
  const baseUrl = input.baseUrl ?? env.META_GRAPH_BASE_URL
  const fetchImpl = input.fetchImpl ?? fetch
  const rawLimit = input.limit ?? 25
  const limit = Math.min(50, Math.max(1, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 25)))

  const path =
    input.platform === 'INSTAGRAM'
      ? `/${encodeURIComponent(input.externalId)}/media`
      : `/${encodeURIComponent(input.externalId)}/posts`
  const url = new URL(graphUrl(baseUrl, version, path))
  url.searchParams.set('fields', 'id')
  url.searchParams.set('limit', String(limit))
  url.searchParams.set('access_token', input.accessToken)

  let response: Response
  try {
    response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(10_000) })
  } catch {
    throw new MetaCommentsError('Não foi possível carregar os posts recentes agora. Tente novamente em instantes.')
  }
  const data = await readJson(response)
  if (!response.ok) {
    const error = asRecord(data['error'])
    const message =
      text(error?.['message']) || 'Não foi possível carregar os posts recentes desta conta.'
    const code = typeof error?.['code'] === 'number' ? error['code'] : null
    throw new MetaCommentsError(message, response.status, code)
  }
  const entries = Array.isArray(data['data']) ? data['data'] : []
  const ids: string[] = []
  for (const entry of entries) {
    const record = asRecord(entry)
    const id = text(record?.['id'])
    if (id) ids.push(id)
  }
  return ids
}
