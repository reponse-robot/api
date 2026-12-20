import crypto from 'node:crypto'
import { env } from '../config/env.ts'

/**
 * State OAuth assinado (proteção CSRF): payload `{ userId, nonce, exp }` em
 * base64url + assinatura HMAC-SHA256 com `JWT_KEY` (ou segredo explícito).
 *
 * O `nonce` também é gravado em cookie HttpOnly no `start` e conferido em
 * tempo constante no callback (vínculo com o navegador que iniciou o fluxo).
 */
export interface OAuthStatePayload {
  userId: string
  nonce: string
  exp: number
}

export interface SignOAuthStateOptions {
  /** Timestamp em ms usado como "agora" (testes). */
  now?: number
  /** Validade em ms; padrão `META_OAUTH_STATE_TTL_MS`. */
  ttlMs?: number
  /** Segredo alternativo (testes); padrão `JWT_KEY` ou fallback de dev. */
  secret?: string
  /** Nonce explícito (usado pelo `createOAuthState` para casar com o cookie). */
  nonce?: string
}

export interface VerifyOAuthStateOptions {
  now?: number
  secret?: string
}

export interface CreateOAuthStateResult {
  state: string
  nonce: string
  /** `Max-Age` do cookie de nonce, em segundos (mesmo TTL do state). */
  maxAgeSeconds: number
}

/** Allowlist de motivos de erro aceitos no redirect `?oauth=error&reason=...`. */
export const OAUTH_ERROR_REASONS = [
  'access_denied',
  'invalid_state',
  'missing_code',
  'config',
  'meta_error',
  'server_error',
] as const

export type OAuthErrorReason = (typeof OAUTH_ERROR_REASONS)[number]

/** Normaliza qualquer motivo para a allowlist (desconhecidos viram `meta_error`). */
export function normalizeOAuthErrorReason(reason: string | null | undefined): OAuthErrorReason {
  const value = (reason ?? '').trim()
  return (OAUTH_ERROR_REASONS as readonly string[]).includes(value) ? (value as OAuthErrorReason) : 'meta_error'
}

const FALLBACK_SECRET = 'comentou-oauth-state-dev-secret'

function stateSecret(override?: string): string {
  return override || env.JWT_KEY || FALLBACK_SECRET
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

function buildSignedState(
  userId: string,
  now: number,
  ttlMs: number,
  nonce: string,
  secretOverride: string | undefined,
): string {
  const payload: OAuthStatePayload = {
    userId,
    nonce,
    exp: now + ttlMs,
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${payloadB64}.${signPayload(payloadB64, stateSecret(secretOverride))}`
}

/** Gera um state assinado para o usuário autenticado (nonce aleatório se omitido). */
export function signOAuthState(userId: string, options: SignOAuthStateOptions = {}): string {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? env.META_OAUTH_STATE_TTL_MS
  const nonce = options.nonce?.trim() || crypto.randomBytes(24).toString('base64url')
  return buildSignedState(userId, now, ttlMs, nonce, options.secret)
}

/**
 * Gera state + nonce de uso único + `Max-Age` do cookie. O `start` grava o
 * nonce no cookie HttpOnly e o callback exige que ele bata com o nonce do
 * state (sem cookie ou divergente → `invalid_state`, sem trocar o code).
 */
export function createOAuthState(userId: string, options: SignOAuthStateOptions = {}): CreateOAuthStateResult {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? env.META_OAUTH_STATE_TTL_MS
  const nonce = options.nonce?.trim() || crypto.randomBytes(32).toString('base64url')
  const state = buildSignedState(userId, now, ttlMs, nonce, options.secret)
  return { state, nonce, maxAgeSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) }
}

/**
 * Valida assinatura (comparação em tempo constante), formato e expiração.
 * Retorna `null` para qualquer state inválido, adulterado ou expirado.
 */
export function verifyOAuthState(state: string, options: VerifyOAuthStateOptions = {}): OAuthStatePayload | null {
  if (!state || typeof state !== 'string') return null

  const parts = state.split('.')
  if (parts.length !== 2) return null
  const [payloadB64, providedSig] = parts
  if (!payloadB64 || !providedSig) return null

  const expectedSig = signPayload(payloadB64, stateSecret(options.secret))
  const provided = Buffer.from(providedSig, 'utf8')
  const expected = Buffer.from(expectedSig, 'utf8')
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const record = parsed as Record<string, unknown>
  const userId = record['userId']
  const nonce = record['nonce']
  const exp = record['exp']
  if (typeof userId !== 'string' || userId.length === 0) return null
  if (typeof nonce !== 'string' || nonce.length === 0) return null
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return null

  const now = options.now ?? Date.now()
  if (exp <= now) return null

  return { userId, nonce, exp }
}
