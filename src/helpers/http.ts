import type { NextFunction, Request, RequestHandler, Response } from 'express'

export function sendError(
  res: Response,
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return res.status(status).json({ success: false, message, ...extra })
}

export function sendData<T>(res: Response, data: T, status = 200): Response {
  return res.status(status).json({ success: true, data })
}

/** Envolve handlers async para que rejeições cheguem ao error handler do Express. */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next)
  }
}

export function authUserId(req: Request): string | null {
  return req.auth?.sub ?? null
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function optStr(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : NaN
}

export function bool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

export function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

/** Aceita apenas 'YYYY-MM'. */
export function isMonth(value: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value)
}

export function currentMonth(): string {
  const now = new Date()
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
}

/** Converte "YYYY-MM" em intervalo [início, fim). */
export function monthRange(month: string): { start: Date; end: Date } {
  const [yearPart, monthPart] = month.split('-')
  const year = Number(yearPart)
  const monthIndex = Number(monthPart) - 1
  const start = new Date(Date.UTC(year, monthIndex, 1))
  const end = new Date(Date.UTC(year, monthIndex + 1, 1))
  return { start, end }
}
