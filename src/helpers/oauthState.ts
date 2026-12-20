import crypto from 'node:crypto'
import { env } from '../config/env.ts'

/**
 * State OAuth assinado (proteção CSRF): payload `{ userId, nonce, exp }` em
 * base64url + assinatura HMAC-SHA256 com `JWT_KEY` (ou segredo explícito).
 * O callback público valida a assinatura e a expiração antes de trocar o code.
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
}

export interface VerifyOAuthStateOptions {
  now?: number
  secret?: string
}

const FALLBACK_SECRET = 'comentou-oauth-state-dev-secret'

function stateSecret(override?: string): string {
  return override || env.JWT_KEY || FALLBACK_SECRET
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

/** Gera um state assinado para o usuário autenticado (uso único por nonce). */
export function signOAuthState(userId: string, options: SignOAuthStateOptions = {}): string {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? env.META_OAUTH_STATE_TTL_MS
  const payload: OAuthStatePayload = {
    userId,
    nonce: crypto.randomBytes(16).toString('base64url'),
    exp: now + ttlMs,
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${payloadB64}.${signPayload(payloadB64, stateSecret(options.secret))}`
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
