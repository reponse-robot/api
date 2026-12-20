import type { NextFunction, Request, Response } from 'express'
import { sendError, str } from '../helpers/http.ts'

interface Bucket {
  count: number
  resetAt: number
}

// Limitador em memória por processo (best-effort, compatível com serverless).
// Protege as rotas de autenticação contra força bruta e abuso de e-mail.
const buckets = new Map<string, Bucket>()
const MAX_KEYS = 10_000

function clientIp(req: Request): string {
  // Usa req.ip (trust proxy configurado em server.ts) em vez de confiar
  // diretamente no primeiro valor de x-forwarded-for, que o cliente controla.
  return req.ip || req.socket.remoteAddress || 'desconhecido'
}

function sweep(now: number): void {
  if (buckets.size < MAX_KEYS) return
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key)
  }
  if (buckets.size >= MAX_KEYS) buckets.clear()
}

export function rateLimit(options: {
  name: string
  windowMs: number
  max: number
  /** Campo do corpo usado como chave extra (ex.: `email` no login/recuperação). */
  emailField?: string
  /** Quando true, também aplica o limite por usuário autenticado (`req.auth.sub`). */
  userScoped?: boolean
}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now()
    sweep(now)

    const keys = [`${options.name}:ip:${clientIp(req)}`]
    if (options.emailField) {
      const body = req.body as Record<string, unknown> | undefined
      const email = str(body?.[options.emailField]).toLowerCase()
      if (email) keys.push(`${options.name}:email:${email}`)
    }
    if (options.userScoped && req.auth?.sub) {
      keys.push(`${options.name}:user:${req.auth.sub}`)
    }

    for (const key of keys) {
      const current = buckets.get(key)
      const bucket =
        current && current.resetAt > now
          ? current
          : { count: 0, resetAt: now + options.windowMs }

      if (bucket.count >= options.max) {
        const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
        res.setHeader('Retry-After', String(retryAfterSeconds))
        buckets.set(key, bucket)
        sendError(res, 429, 'Muitas tentativas. Aguarde alguns minutos e tente novamente.', {
          code: 'RATE_LIMITED',
          retryAfterSeconds,
        })
        return
      }

      bucket.count += 1
      buckets.set(key, bucket)
    }

    next()
  }
}
