import type { NextFunction, Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import { env } from '../config/env.ts'
import { sendError } from '../helpers/http.ts'
import { normalizePlanCode } from '../constants/planAccess.ts'
import tb_users from '../domains/schemas/tb_users.ts'
import type { TokenPayload } from '../types/auth.ts'

export type { TokenPayload }

function readToken(req: Request): string | null {
  const header = req.headers['authorization']
  return header?.startsWith('Bearer ') ? header.slice(7) : null
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = readToken(req)
  if (!token) {
    sendError(res, 401, 'Token não informado.')
    return
  }

  let payload: TokenPayload
  try {
    payload = jwt.verify(token, env.JWT_KEY) as TokenPayload
  } catch {
    sendError(res, 401, 'Sessão inválida ou expirada.')
    return
  }

  try {
    // Status, e-mail, plano e tipo vêm do banco: desativar a conta vale na hora,
    // mesmo com um token antigo ainda válido, e o acesso por plano é sempre atual.
    const user = await tb_users.findOne({ id: payload.sub }).lean()
    if (!user) {
      sendError(res, 401, 'Sessão inválida ou expirada.')
      return
    }
    if (user.status === 'blocked') {
      sendError(res, 403, 'Conta desativada. Fale com o suporte.', { code: 'ACCOUNT_BLOCKED' })
      return
    }
    if (user.emailVerified === false) {
      sendError(res, 403, 'Confirme seu e-mail para acessar.', { code: 'EMAIL_NOT_VERIFIED', email: user.email })
      return
    }
    if (user.status === 'inactive') {
      sendError(res, 403, 'Sua conta está inativa. Fale com o suporte.', { code: 'ACCOUNT_INACTIVE' })
      return
    }

    req.auth = {
      sub: user.id,
      type: user.type ?? 'user',
      plan: normalizePlanCode(user.plan),
      status: 'active',
      emailVerified: true,
    }
    next()
  } catch (error) {
    next(error)
  }
}

export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = readToken(req)
  if (!token) {
    next()
    return
  }

  try {
    const payload = jwt.verify(token, env.JWT_KEY) as TokenPayload
    // Mesmo em rota pública, o tipo/status vem do banco: um admin rebaixado
    // ou bloqueado não continua com privilégios de um token antigo.
    const user = await tb_users.findOne({ id: payload.sub }).lean()
    if (user && user.status !== 'blocked' && user.status !== 'inactive' && user.emailVerified !== false) {
      req.auth = {
        sub: user.id,
        type: user.type ?? 'user',
        plan: normalizePlanCode(user.plan),
        status: 'active',
        emailVerified: true,
      }
    }
  } catch {
    // Token inválido é tratado como visitante; rotas protegidas usam authMiddleware.
  }
  next()
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.auth?.type !== 'admin') {
    sendError(res, 403, 'Acesso restrito a administradores.')
    return
  }
  next()
}
