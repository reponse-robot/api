import bcrypt from 'bcrypt'
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { env, isProduction } from '../../config/env.ts'
import tb_users from '../../domains/schemas/tb_users.ts'
import {
  isEmailConfigured,
  notifyAdmin,
  sendAccessCredentialsEmail,
  sendEmailVerificationEmail,
  sendPasswordResetEmail,
} from '../../helpers/email.ts'
import { generatePassword } from '../../helpers/password.ts'
import { normalizePlanCode, planLabel } from '../../constants/planAccess.ts'
import { isAdminEmail } from '../users/adminEmails.ts'
import type { PublicUser } from '../../types/auth.ts'

export type { PublicUser }

/** Erro de acesso com código estável para o front decidir o que mostrar. */
export class AccessError extends Error {
  status: number
  code: string
  details: Record<string, unknown>

  constructor(status: number, message: string, code: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'AccessError'
    this.status = status
    this.code = code
    this.details = details
  }
}

interface UserRecord {
  id: string
  name: string
  email: string
  passwordHash: string
  type?: 'user' | 'admin'
  role?: 'user' | 'admin'
  status?: 'active' | 'inactive' | 'blocked'
  emailVerified?: boolean
  emailVerificationTokenHash?: string | null
  emailVerificationExpires?: Date | null
  plan?: string
  resetTokenHash: string | null
  resetTokenExpires: Date | null
  weeklyEmailEnabled?: boolean
}

export function toPublicUser(user: {
  id: string
  name: string
  email: string
  type?: 'user' | 'admin'
  role?: 'user' | 'admin'
  plan?: string
  emailVerified?: boolean
  status?: 'active' | 'inactive' | 'blocked'
  weeklyEmailEnabled?: boolean
}): PublicUser {
  const type = user.type ?? user.role ?? 'user'
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    type,
    role: type,
    plan: normalizePlanCode(user.plan),
    emailVerified: user.emailVerified !== false,
    status: user.status === 'blocked' ? 'blocked' : user.status === 'inactive' ? 'inactive' : 'active',
    weeklyEmailEnabled: user.weeklyEmailEnabled === true,
  }
}

function signToken(user: UserRecord): string {
  const options = { expiresIn: env.JWT_EXPIRES_IN } as jwt.SignOptions
  return jwt.sign({ sub: user.id, type: user.type ?? user.role ?? 'user' }, env.JWT_KEY, options)
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

export interface AuthResult {
  token: string
  user: PublicUser
  /** Presente na ativação por e-mail: indica se o e-mail com a senha foi entregue. */
  passwordEmailDelivered?: boolean
}

export interface RegisterResult {
  user: PublicUser
  message: string
  /** true quando o provedor de e-mail aceitou o envio. */
  verificationSent: boolean
  /** Só em desenvolvimento, para testar o fluxo sem provedor configurado. */
  verificationUrl: string | null
}

const VERIFICATION_TTL_MS = 30 * 60 * 1000

function buildVerificationUrl(token: string): string {
  return `${env.APP_URL.replace(/\/$/, '')}/validate?token=${token}`
}

/**
 * Remove códigos de confirmação vencidos. O código vale 30 minutos e deixa de
 * existir no banco; um novo só é emitido quando o usuário pede o reenvio.
 */
export async function clearExpiredEmailVerificationTokens(): Promise<number> {
  const result = await tb_users.updateMany(
    { emailVerificationExpires: { $lte: new Date() } },
    { $set: { emailVerificationTokenHash: null, emailVerificationExpires: null } },
  )
  return result.modifiedCount
}

export default class AuthService {
  static async register(input: { name: string; email: string; password: string }): Promise<RegisterResult> {
    const email = input.email.toLowerCase().trim()
    const existing = await tb_users.findOne({ email }).lean()
    if (existing) throw new Error('Já existe uma conta com este e-mail.')

    // Sem provedor de e-mail em produção, a conta ficaria sem como ser ativada.
    if (isProduction && !isEmailConfigured()) {
      throw new Error('O envio de e-mails está indisponível no momento. Tente novamente em alguns instantes.')
    }

    const passwordHash = await bcrypt.hash(input.password, 10)
    const verificationToken = crypto.randomBytes(32).toString('hex')
    const verificationExpires = new Date(Date.now() + VERIFICATION_TTL_MS)

    await clearExpiredEmailVerificationTokens()

    const adminEmail = isAdminEmail(email)

    // Cadastro público nunca cria administrador: a promoção é feita somente
    // pela lista ADMIN_EMAILS ou pelo painel de gestão.
    const created = await tb_users.create({
      name: input.name.trim(),
      email,
      passwordHash,
      type: adminEmail ? 'admin' : 'user',
      plan: adminEmail ? 'pro' : 'free',
      status: 'inactive',
      emailVerified: false,
      emailVerificationTokenHash: hashToken(verificationToken),
      emailVerificationExpires: verificationExpires,
      ...(adminEmail ? { manualAccess: true, planSource: 'admin' as const, planUpdatedAt: new Date() } : {}),
    })

    const user = created.toObject() as unknown as UserRecord

    notifyAdmin('Novo cadastro', [
      ['Nome', user.name],
      ['E-mail', user.email],
      ['Plano', normalizePlanCode(user.plan)],
      ['Origem', 'cadastro público'],
    ])

    const verificationUrl = buildVerificationUrl(verificationToken)
    let verificationSent = false
    try {
      const result = await sendEmailVerificationEmail(user.email, user.name, verificationUrl)
      verificationSent = result.delivered
    } catch (error) {
      console.error('[cadastro] falha ao enviar confirmação de e-mail:', error)
    }

    return {
      user: toPublicUser(user),
      message: verificationSent
        ? 'Conta criada. Enviamos um link de confirmação para o seu e-mail.'
        : 'Conta criada. Use o botão de reenviar para receber o link de confirmação.',
      verificationSent,
      verificationUrl: verificationSent || isProduction ? null : verificationUrl,
    }
  }

  static async verifyEmail(token: string): Promise<AuthResult> {
    const tokenHash = hashToken(token)
    const found = await tb_users
      .findOne({
        emailVerificationTokenHash: tokenHash,
        emailVerificationExpires: { $gt: new Date() },
      })
      .lean()

    if (!found) {
      await tb_users.updateOne(
        { emailVerificationTokenHash: tokenHash },
        { $set: { emailVerificationTokenHash: null, emailVerificationExpires: null } },
      )
      throw new Error('Link de confirmação inválido ou expirado. Peça um novo e-mail.')
    }

    const user = found as unknown as UserRecord
    if (user.status === 'blocked') {
      throw new AccessError(403, 'Conta desativada. Fale com o suporte.', 'ACCOUNT_BLOCKED')
    }

    // Ao validar o e-mail, a conta é ativada e uma NOVA senha forte é gerada
    // e enviada por e-mail (o usuário ainda não tinha senha utilizável).
    const newPassword = generatePassword(14)
    const passwordHash = await bcrypt.hash(newPassword, 10)

    await tb_users.updateOne(
      { id: user.id },
      {
        $set: {
          emailVerified: true,
          status: 'active',
          passwordHash,
          emailVerificationTokenHash: null,
          emailVerificationExpires: null,
          resetTokenHash: null,
          resetTokenExpires: null,
        },
      },
    )

    let passwordEmailDelivered = false
    try {
      const loginUrl = `${env.APP_URL.replace(/\/$/, '')}/login`
      const result = await sendAccessCredentialsEmail(
        user.email,
        user.name,
        newPassword,
        loginUrl,
        planLabel(user.plan),
      )
      passwordEmailDelivered = result.delivered
    } catch (error) {
      console.error(
        '[ativação] falha ao enviar a nova senha por e-mail:',
        error instanceof Error ? error.message : String(error),
      )
      notifyAdmin('Ativação concluída, mas a senha não foi entregue por e-mail', [
        ['Nome', user.name],
        ['E-mail', user.email],
        ['Plano', planLabel(user.plan)],
        ['Ação sugerida', 'Use “Esqueci a senha” ou redefina a senha no painel admin.'],
      ])
    }

    const confirmed: UserRecord = {
      ...user,
      emailVerified: true,
      status: 'active',
      passwordHash,
    }
    return { token: signToken(confirmed), user: toPublicUser(confirmed), passwordEmailDelivered }
  }

  static async resendVerification(
    emailInput: string,
  ): Promise<{ sent: boolean; verificationUrl: string | null }> {
    const email = emailInput.toLowerCase().trim()
    const found = await tb_users.findOne({ email }).lean()

    // Resposta genérica: não revela se o e-mail existe nem se já foi confirmado.
    if (!found || found.emailVerified === true || found.status === 'blocked') {
      return { sent: false, verificationUrl: null }
    }

    await clearExpiredEmailVerificationTokens()

    const user = found as unknown as UserRecord
    const verificationToken = crypto.randomBytes(32).toString('hex')
    const verificationExpires = new Date(Date.now() + VERIFICATION_TTL_MS)

    await tb_users.updateOne(
      { id: user.id },
      {
        $set: {
          emailVerificationTokenHash: hashToken(verificationToken),
          emailVerificationExpires: verificationExpires,
        },
      },
    )

    const verificationUrl = buildVerificationUrl(verificationToken)
    let delivered = false
    try {
      const result = await sendEmailVerificationEmail(user.email, user.name, verificationUrl)
      delivered = result.delivered
    } catch (error) {
      console.error('[confirmação] falha ao reenviar e-mail:', error)
    }

    return { sent: delivered, verificationUrl: delivered || isProduction ? null : verificationUrl }
  }

  static async login(input: { email: string; password: string }): Promise<AuthResult> {
    const email = input.email.toLowerCase().trim()
    const found = await tb_users.findOne({ email }).lean()
    if (!found) throw new Error('E-mail ou senha incorretos.')

    const user = found as unknown as UserRecord
    const matches = await bcrypt.compare(input.password, user.passwordHash)
    if (!matches) throw new Error('E-mail ou senha incorretos.')
    if (user.status === 'blocked') {
      throw new AccessError(403, 'Conta desativada. Fale com o suporte.', 'ACCOUNT_BLOCKED')
    }
    if (user.emailVerified === false) {
      throw new AccessError(
        403,
        'Confirme seu e-mail para entrar.',
        'EMAIL_NOT_VERIFIED',
        { email: user.email },
      )
    }
    if (user.status === 'inactive') {
      throw new AccessError(403, 'Sua conta está inativa. Fale com o suporte.', 'ACCOUNT_INACTIVE')
    }

    // Garante a promoção imediata de e-mails administrativos mesmo em processo
    // serverless já aquecido.
    if (isAdminEmail(user.email) && user.type !== 'admin') {
      const currentPlan = normalizePlanCode(user.plan)
      const promotedPlan = currentPlan === 'free' ? 'pro' : currentPlan
      const patch: Record<string, unknown> = { type: 'admin' }
      if (user.emailVerified !== true) patch['emailVerified'] = true
      if (promotedPlan !== currentPlan) {
        patch['plan'] = 'pro'
        patch['manualAccess'] = true
        patch['planSource'] = 'admin'
        patch['planUpdatedAt'] = new Date()
      }
      await tb_users.collection.updateOne({ id: user.id }, { $set: patch })
      user.type = 'admin'
      user.plan = promotedPlan
    }

    return { token: signToken(user), user: toPublicUser(user) }
  }

  static async forgotPassword(emailInput: string): Promise<{ resetUrl: string | null }> {
    const email = emailInput.toLowerCase().trim()
    const found = await tb_users.findOne({ email }).lean()
    if (!found) return { resetUrl: null }

    const user = found as unknown as UserRecord
    const token = crypto.randomBytes(32).toString('hex')
    const expires = new Date(Date.now() + 60 * 60 * 1000)

    await tb_users.updateOne(
      { id: user.id },
      { $set: { resetTokenHash: hashToken(token), resetTokenExpires: expires } },
    )

    const resetUrl = `${env.APP_URL.replace(/\/$/, '')}/redefinir-senha?token=${token}`
    const { delivered } = await sendPasswordResetEmail(user.email, user.name, resetUrl)

    // Só devolve o link em desenvolvimento quando não há provedor de e-mail.
    // Em produção um SMTP fora do ar nunca pode expor o token de redefinição.
    return { resetUrl: delivered || isProduction ? null : resetUrl }
  }

  static async resetPassword(token: string, password: string): Promise<void> {
    const tokenHash = hashToken(token)
    const passwordHash = await bcrypt.hash(password, 10)

    // Consome o token de forma atômica: o filtro exige token válido e não
    // expirado, e a mesma operação já apaga o hash. Assim o link é de uso
    // único e não pode ser reutilizado nem em requisições concorrentes.
    const updated = await tb_users
      .findOneAndUpdate(
        { resetTokenHash: tokenHash, resetTokenExpires: { $gt: new Date() } },
        { $set: { passwordHash, resetTokenHash: null, resetTokenExpires: null } },
        { new: true },
      )
      .lean()

    if (!updated) {
      // Limpa também um token expirado/inválido que ainda esteja pendente.
      await tb_users.updateOne(
        { resetTokenHash: tokenHash, resetTokenExpires: { $lte: new Date() } },
        { $set: { resetTokenHash: null, resetTokenExpires: null } },
      )
      throw new Error('Link de redefinição inválido ou expirado.')
    }
  }
}
