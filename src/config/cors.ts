import { env, isProduction } from './env.ts'

const localOrigins = ['http://localhost:5173', 'http://127.0.0.1:5173']

/**
 * Domínios oficiais do DMGo. Sempre liberados em produção,
 * independentemente de CORS_ORIGINS, para que o front publicado (Vercel) e o
 * domínio próprio nunca fiquem bloqueados por variável de ambiente ausente.
 */
const productionOrigins = [
  'https://app.dmgo.com.br',
  'https://dmgo.com.br',
  'https://www.dmgo.com.br',
  'https://dmgo-front.vercel.app',
]

const configuredOrigins = (env.CORS_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)
  .filter((origin) => !isProduction || !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin))

export const ALLOWED_ORIGINS = Array.from(
  new Set([...(isProduction ? productionOrigins : localOrigins), ...configuredOrigins]),
)

/** Aceita também os previews da Vercel do próprio projeto. */
function isVercelPreview(origin: string): boolean {
  return /^https:\/\/dmgo-[a-z0-9-]+\.vercel\.app$/i.test(origin)
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!isProduction) return true
  if (!origin || origin === '*') return true
  return ALLOWED_ORIGINS.includes(origin) || isVercelPreview(origin)
}

export function corsOriginCallback(
  origin: string | undefined,
  callback: (error: Error | null, allow: boolean) => void,
): void {
  callback(null, isAllowedOrigin(origin))
}
