import { env, isProduction } from '../config/env.ts'
import { decryptToken } from '../helpers/crypto.ts'

export class MetaGraphError extends Error {
  status: number
  metaCode: number | null
  constructor(message: string, status: number, metaCode: number | null = null) {
    super(message)
    this.name = 'MetaGraphError'
    this.status = status
    this.metaCode = metaCode
  }
}

function graphUrl(path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`
  return `${env.META_GRAPH_BASE_URL}/${env.META_GRAPH_VERSION}${clean}`
}

async function graphPost(path: string, body: Record<string, unknown>, token: string): Promise<Record<string, unknown>> {
  const response = await fetch(graphUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, access_token: token }),
    signal: AbortSignal.timeout(15_000),
  })

  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    const error = (data['error'] ?? {}) as Record<string, unknown>
    const message = typeof error['message'] === 'string' ? error['message'] : `Graph API respondeu ${response.status}`
    const code = typeof error['code'] === 'number' ? error['code'] : null
    throw new MetaGraphError(message, response.status, code)
  }
  return data
}

async function graphGet(path: string, token: string): Promise<Record<string, unknown>> {
  const url = new URL(graphUrl(path))
  url.searchParams.set('access_token', token)
  url.searchParams.set('fields', 'id,username,name')
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    const error = (data['error'] ?? {}) as Record<string, unknown>
    const message = typeof error['message'] === 'string' ? error['message'] : `Graph API respondeu ${response.status}`
    const code = typeof error['code'] === 'number' ? error['code'] : null
    throw new MetaGraphError(message, response.status, code)
  }
  return data
}

export interface MetaAccountToken {
  externalId: string
  platform: 'INSTAGRAM' | 'FACEBOOK' | 'TIKTOK'
  accessTokenEnc: string
  metadata?: Record<string, unknown>
}

function resolveToken(account: MetaAccountToken): { token: string; simulated: boolean } {
  if (isProduction) {
    // Em produção NUNCA simula em silêncio: uma chave rotacionada, token
    // ilegível ou integração desligada precisa falhar, não consumir cota e
    // gravar SENT com IDs falsos.
    if (account.metadata?.['mock'] === true) {
      throw new MetaGraphError('Conta em modo simulado não é permitida em produção.', 503)
    }
    if (!env.META_GRAPH_ENABLED) {
      throw new MetaGraphError('Integração com a Meta desativada em produção.', 503)
    }
    let token = ''
    try {
      token = decryptToken(account.accessTokenEnc)
    } catch {
      throw new MetaGraphError('Não foi possível descriptografar o token da conta. Reconecte a conta.', 503)
    }
    if (!token || token.startsWith('dev-')) {
      throw new MetaGraphError('Token da conta inválido. Reconecte a conta.', 503)
    }
    return { token, simulated: false }
  }

  const mockFlag = account.metadata?.['mock'] === true
  if (mockFlag) return { token: '', simulated: true }
  let token = ''
  try {
    token = decryptToken(account.accessTokenEnc)
  } catch {
    token = ''
  }
  if (!env.META_GRAPH_ENABLED) return { token: '', simulated: true }
  if (!token || token.startsWith('dev-')) {
    // Em desenvolvimento é comum cadastrar um token fictício para testar a fila.
    return { token: token || 'dev-token', simulated: true }
  }
  return { token, simulated: false }
}

/** Resposta pública a um comentário (Instagram: /replies; Facebook: /comments). */
export async function replyToComment(input: {
  account: MetaAccountToken
  commentId: string
  message: string
}): Promise<{ id: string | null; simulated: boolean }> {
  const { token, simulated } = resolveToken(input.account)
  if (simulated) return { id: `sim-reply-${input.commentId}`, simulated: true }

  const path =
    input.account.platform === 'INSTAGRAM'
      ? `/${encodeURIComponent(input.commentId)}/replies`
      : `/${encodeURIComponent(input.commentId)}/comments`
  const data = await graphPost(path, { message: input.message }, token)
  return { id: typeof data['id'] === 'string' ? data['id'] : null, simulated: false }
}

/** Envia DM privada disparada pelo comentário (private reply). */
export async function sendDirectMessage(input: {
  account: MetaAccountToken
  commentId: string | null
  recipientId: string
  message: string
}): Promise<{ id: string | null; simulated: boolean }> {
  const { token, simulated } = resolveToken(input.account)
  if (simulated) return { id: `sim-dm-${input.recipientId}`, simulated: true }

  const recipient = input.commentId ? { comment_id: input.commentId } : { id: input.recipientId }
  const path = `/${encodeURIComponent(input.account.externalId)}/messages`
  const data = await graphPost(
    path,
    { recipient, message: { text: input.message } },
    token,
  )
  return {
    id: typeof data['message_id'] === 'string' ? data['message_id'] : typeof data['id'] === 'string' ? data['id'] : null,
    simulated: false,
  }
}

/** Verifica se o token da conta ainda é válido consultando a Graph API. */
export async function checkAccountHealth(account: MetaAccountToken): Promise<{ ok: boolean; detail: string }> {
  try {
    const { token, simulated } = resolveToken(account)
    if (simulated) return { ok: true, detail: 'Token simulado (desenvolvimento).' }
    const data = await graphGet(`/${encodeURIComponent(account.externalId)}`, token)
    return { ok: true, detail: String(data['username'] ?? data['name'] ?? 'Conta válida') }
  } catch (error) {
    if (error instanceof MetaGraphError) return { ok: false, detail: error.message }
    return { ok: false, detail: error instanceof Error ? error.message : 'Falha ao consultar a Meta.' }
  }
}

/** Token inválido/expirado: a Meta usa os códigos 190 e 102. */
export function isTokenError(error: unknown): boolean {
  return error instanceof MetaGraphError && (error.metaCode === 190 || error.metaCode === 102)
}
