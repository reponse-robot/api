import crypto from 'node:crypto'
import { env, isProduction } from '../config/env.ts'

const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 12
const VERSION = 'v1'

const DEV_KEY_PREFIX = 'dmgo-dev-key'
// Prefixo legado mantido somente para descriptografar tokens já salvos em dev
// antes do rebrand (não é usado para criptografar novos tokens).
const LEGACY_DEV_KEY_PREFIXES = ['comentou-dev-key']

function deriveDevKey(prefix: string): Buffer {
  return crypto.createHash('sha256').update(`${prefix}:${env.JWT_KEY || 'dev'}`).digest()
}

function resolveKey(): Buffer {
  const raw = env.TOKEN_ENCRYPTION_KEY.trim()
  if (raw) {
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex')
    const decoded = Buffer.from(raw, 'base64')
    if (decoded.length === 32) return decoded
    throw new Error('TOKEN_ENCRYPTION_KEY inválida: use 64 caracteres hexadecimais ou base64 de 32 bytes.')
  }

  if (isProduction) {
    throw new Error('TOKEN_ENCRYPTION_KEY é obrigatória em produção para criptografar tokens das contas sociais.')
  }

  // Em desenvolvimento, deriva uma chave estável do JWT_KEY para não impedir
  // o fluxo local quando a variável não está configurada.
  return deriveDevKey(DEV_KEY_PREFIX)
}

/** Criptografa um segredo (token OAuth) em AES-256-GCM. Formato: v1:iv:tag:ciphertext (base64). */
export function encryptToken(plainText: string): string {
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv(ALGORITHM, resolveKey(), iv)
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [VERSION, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':')
}

function decryptWithKey(ivB64: string, tagB64: string, dataB64: string, key: Buffer): string {
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8')
}

/** Descriptografa um token gerado por encryptToken. */
export function decryptToken(payload: string): string {
  const parts = payload.split(':')
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Token criptografado em formato inválido.')
  }
  const [, ivB64, tagB64, dataB64] = parts
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Token criptografado incompleto.')

  const keys: Buffer[] = [resolveKey()]
  if (!env.TOKEN_ENCRYPTION_KEY.trim() && !isProduction) {
    for (const prefix of LEGACY_DEV_KEY_PREFIXES) keys.push(deriveDevKey(prefix))
  }
  let lastError: unknown = null
  for (const key of keys) {
    try {
      return decryptWithKey(ivB64, tagB64, dataB64, key)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Não foi possível descriptografar o token.')
}

/** Hash SHA-256 em hexadecimal. */
export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

/** Hash do IP do visitante para rastreamento de cliques sem armazenar o IP puro. */
export function hashIp(ip: string | undefined | null): string | null {
  if (!ip) return null
  const normalized = ip.split(',')[0]?.trim()
  if (!normalized) return null
  return sha256(`${env.CLICK_IP_SALT}:${normalized}`)
}

/** Compara dois segredos em tempo constante. */
export function safeEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
