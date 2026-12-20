import crypto from 'node:crypto'

/**
 * Cookie de vínculo do state OAuth com o navegador que iniciou o fluxo
 * (proteção contra CSRF / consent phishing). O nonce é aleatório, de uso único,
 * fica em cookie HttpOnly restrito ao caminho do OAuth e é comparado com o
 * nonce assinado do state no callback; o callback sempre o apaga.
 */
export const OAUTH_NONCE_COOKIE = 'comentou_oauth_nonce'
export const OAUTH_COOKIE_PATH = '/api/v1/social-accounts/oauth'

export interface OAuthCookieOptions {
  /** `Secure` apenas em produção (HTTPS); em desenvolvimento HTTP fica sem. */
  secure: boolean
  /** Mesmo TTL do state assinado, em segundos. */
  maxAgeSeconds: number
}

export function serializeOAuthNonceCookie(nonce: string, options: OAuthCookieOptions): string {
  const parts = [
    `${OAUTH_NONCE_COOKIE}=${encodeURIComponent(nonce)}`,
    `Path=${OAUTH_COOKIE_PATH}`,
    `Max-Age=${Math.max(1, Math.floor(options.maxAgeSeconds))}`,
    'HttpOnly',
    'SameSite=Lax',
  ]
  if (options.secure) parts.push('Secure')
  return parts.join('; ')
}

/** Cabeçalho que apaga o cookie de nonce (single-use: sucesso e erro). */
export function clearOAuthNonceCookie(options: { secure: boolean }): string {
  const parts = [
    `${OAUTH_NONCE_COOKIE}=`,
    `Path=${OAUTH_COOKIE_PATH}`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    'SameSite=Lax',
  ]
  if (options.secure) parts.push('Secure')
  return parts.join('; ')
}

/** Lê um cookie do header `Cookie` sem depender de biblioteca externa. */
export function readCookie(header: string | undefined | null, name: string): string | null {
  if (!header || !name) return null
  for (const chunk of header.split(';')) {
    const index = chunk.indexOf('=')
    if (index < 0) continue
    const key = chunk.slice(0, index).trim()
    if (key !== name) continue
    const raw = chunk.slice(index + 1).trim()
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }
  return null
}

/** Compara o nonce do cookie com o nonce do state em tempo constante. */
export function oauthNonceMatches(
  cookieNonce: string | null | undefined,
  stateNonce: string | null | undefined,
): boolean {
  if (!cookieNonce || !stateNonce) return false
  const a = Buffer.from(cookieNonce, 'utf8')
  const b = Buffer.from(stateNonce, 'utf8')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
