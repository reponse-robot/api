import bcrypt from 'bcrypt'
import crypto from 'node:crypto'
import type { Request, Response } from 'express'
import tb_users from '../../domains/schemas/tb_users.ts'
import tb_plans from '../../domains/schemas/tb_plans.ts'
import tb_orders from '../../domains/schemas/tb_orders.ts'
import tb_subscriptions from '../../domains/schemas/tb_subscriptions.ts'
import tb_socialAccounts from '../../domains/schemas/tb_socialAccounts.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import tb_shortLinks from '../../domains/schemas/tb_shortLinks.ts'
import tb_linkClicks from '../../domains/schemas/tb_linkClicks.ts'
import tb_interactionLogs from '../../domains/schemas/tb_interactionLogs.ts'
import tb_broadcasts from '../../domains/schemas/tb_broadcasts.ts'
import tb_broadcastRecipients from '../../domains/schemas/tb_broadcastRecipients.ts'
import tb_broadcastQueue from '../../domains/schemas/tb_broadcastQueue.ts'
import tb_usagePeriods from '../../domains/schemas/tb_usagePeriods.ts'
import { authUserId, bool, isEmail, sendData, sendError, str } from '../../helpers/http.ts'
import { toPublicUser } from '../auth/authService.ts'
import { isPaidPlan, normalizePlanCode, planLabel } from '../../constants/planAccess.ts'
import { subscriptionGrantsAccess } from '../plans/planAccessService.ts'
import { deactivateUserAutomations } from '../plans/subscriptionExpirationService.ts'
import {
  isEmailConfigured,
  notifyAdmin,
  sendAccessCredentialsEmail,
  sendEmailVerificationEmail,
} from '../../helpers/email.ts'
import { generatePassword } from '../../helpers/password.ts'
import { env, isProduction } from '../../config/env.ts'
import { buildUserDataBundle } from '../export/exportController.ts'

interface UserRecord {
  id: string
  name: string
  email: string
  passwordHash: string
  type?: 'user' | 'admin'
  role?: 'user' | 'admin'
  status?: 'active' | 'inactive' | 'blocked'
  emailVerified?: boolean
  plan?: string
  manualAccess?: boolean
  accessExpiresAt?: Date | null
  accessExpiredAt?: Date | null
  planExpiryNotifiedFor?: Date | null
  planSource?: string
  planUpdatedAt?: Date
  weeklyEmailEnabled?: boolean
  createdAt: Date
}

const USER_STATUSES: Array<'active' | 'inactive' | 'blocked'> = ['active', 'inactive', 'blocked']
const USER_TYPES = ['user', 'admin']

interface CredentialsEmailResult {
  /** true quando existe provedor de e-mail configurado (Resend/SMTP). */
  sent: boolean
  /** true quando o provedor aceitou a mensagem. */
  delivered: boolean
}

/** Envia (best-effort) os dados de acesso definidos pelo admin. */
async function deliverCredentials(input: {
  name: string
  email: string
  password: string
  plan: string
}): Promise<CredentialsEmailResult> {
  const sent = isEmailConfigured()
  try {
    const result = await sendAccessCredentialsEmail(
      input.email,
      input.name,
      input.password,
      `${env.APP_URL.replace(/\/$/, '')}/login`,
      planLabel(input.plan),
    )
    return { sent, delivered: result.delivered }
  } catch (error) {
    console.error(
      '[admin] falha ao enviar credenciais:',
      error instanceof Error ? error.message : String(error),
    )
    return { sent, delivered: false }
  }
}

async function planExists(plan: string): Promise<boolean> {
  if (plan === 'free') return true
  const found = await tb_plans.findOne({ code: plan }).lean()
  return Boolean(found)
}

/**
 * Código interno do pseudo-plano Gift no painel admin. Não existe em
 * `tb_plans` nem no catálogo de vendas: o admin escolhe qual plano pago o
 * Gift espelha (Criador, Pro ou Agência) e por quantos dias vale.
 */
const GIFT_PLAN_CODE = 'gift'
const GIFT_DEFAULT_DAYS = 90
const GIFT_MAX_DAYS = 3650

/**
 * Resolve o plano enviado pelo admin. Além do pseudo-plano `gift` (legado,
 * espelha Pro), aceita `gift: true` + `giftPlan` com o plano pago espelhado
 * (criador/pro/agencia). Retorna erro se o Gift apontar para um plano inválido.
 */
function resolveAdminPlanInput(body: Record<string, unknown>): {
  plan: string
  giftPlan: boolean
  error: string | null
} {
  const rawPlan = normalizePlanCode(str(body['plan']))
  const rawGiftPlan = str(body['giftPlan']).trim().toLowerCase()
  if (rawPlan === GIFT_PLAN_CODE) {
    if (!rawGiftPlan) return { plan: 'pro', giftPlan: true, error: null }
    const mirror = normalizePlanCode(rawGiftPlan)
    if (!isPaidPlan(mirror)) {
      return { plan: mirror, giftPlan: true, error: 'Escolha um plano pago para o Gift.' }
    }
    return { plan: mirror, giftPlan: true, error: null }
  }
  return { plan: rawPlan, giftPlan: false, error: null }
}

/** Lê `giftDays`: ausente = não informado; 0/null = sem expiração; 1..3650 = dias. */
function parseGiftDaysInput(raw: unknown): {
  provided: boolean
  days: number | null
  error: string | null
} {
  if (raw === undefined || raw === null || raw === '') {
    return { provided: false, days: null, error: null }
  }
  const value = typeof raw === 'number' ? raw : Number(str(raw))
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > GIFT_MAX_DAYS) {
    return {
      provided: true,
      days: null,
      error: `Informe os dias de validade do Gift (1 a ${GIFT_MAX_DAYS}; 0 = sem expiração).`,
    }
  }
  return { provided: true, days: value === 0 ? null : value, error: null }
}

function expiryFromDays(days: number, now = new Date()): Date {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
}

/** Garante que automações fiquem desligadas quando o usuário perde o acesso. */
async function deactivateAutomationsIfNoAccess(userId: string): Promise<void> {
  const user = await tb_users.findOne({ id: userId }).lean()
  if (!user) return
  if (user.status === 'blocked' || user.status === 'inactive') {
    await deactivateUserAutomations(userId)
    return
  }
  // Admin ativo nunca é bloqueado por plano.
  if (user.type === 'admin') return
  const planPaid = isPaidPlan(user.plan)
  const now = Date.now()
  const giftActive =
    user.manualAccess === true &&
    planPaid &&
    (!user.accessExpiresAt || new Date(user.accessExpiresAt).getTime() > now)
  if (giftActive) return
  if (planPaid) {
    const subscription = await tb_subscriptions.findOne({ userId }).sort({ createdAt: -1 }).lean()
    if (subscriptionGrantsAccess(subscription, new Date(now))) return
  }
  await deactivateUserAutomations(userId)
}

/** Ordem dos planos para classificar mudança como upgrade ou downgrade. */
const PLAN_RANK: Record<string, number> = { free: 0, criador: 1, pro: 2, agencia: 3 }

function classifyPlanChange(previous: string, next: string): string | null {
  const prev = PLAN_RANK[normalizePlanCode(previous)] ?? 0
  const nxt = PLAN_RANK[normalizePlanCode(next)] ?? 0
  if (prev === nxt) return null
  return nxt > prev ? 'Upgrade de plano (admin)' : 'Downgrade de plano (admin)'
}

function toAdminUser(user: UserRecord) {
  const type = user.type ?? (user as { role?: 'user' | 'admin' }).role ?? 'user'
  const manualAccess = type !== 'admin' && user.manualAccess === true
  const accessExpiresAt = user.accessExpiresAt ? new Date(user.accessExpiresAt) : null
  // `accessExpiresAt` só é gravado em Gift, então uma data passada indica
  // Gift vencido mesmo depois que a rotina zera `manualAccess`.
  const giftExpired =
    type !== 'admin' &&
    accessExpiresAt !== null &&
    accessExpiresAt.getTime() <= Date.now()
  return {
    ...toPublicUser(user),
    status: user.status === 'blocked' ? 'blocked' : user.status === 'inactive' ? 'inactive' : 'active',
    emailVerified: user.emailVerified !== false,
    // Gift / cortesia: plano liberado manualmente pelo admin, com expiração.
    // Administrador nunca é Gift (tem acesso total próprio).
    manualAccess,
    isGift: manualAccess || giftExpired,
    giftExpired,
    accessExpiresAt: accessExpiresAt ? accessExpiresAt.toISOString() : null,
    accessExpiredAt: user.accessExpiredAt ? new Date(user.accessExpiredAt).toISOString() : null,
    createdAt: user.createdAt,
  }
}

export default class UserController {
  static async me(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const found = await tb_users.findOne({ id: userId }).lean()
    if (!found) return sendError(res, 404, 'Usuário não encontrado.')

    return sendData(res, toPublicUser(found as unknown as UserRecord))
  }

  static async updateMe(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const name = str(req.body['name'])
    if (name.length < 2) return sendError(res, 400, 'Informe um nome válido.')

    const updated = await tb_users.findOneAndUpdate({ id: userId }, { $set: { name } }, { new: true }).lean()
    if (!updated) return sendError(res, 404, 'Usuário não encontrado.')

    return sendData(res, toPublicUser(updated as unknown as UserRecord))
  }

  static async updatePassword(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const currentPassword = str(req.body['currentPassword'])
    const newPassword = str(req.body['newPassword'])
    if (!currentPassword) return sendError(res, 400, 'Informe sua senha atual.')
    if (newPassword.length < 8) return sendError(res, 400, 'A nova senha deve ter pelo menos 8 caracteres.')

    const found = await tb_users.findOne({ id: userId }).lean()
    if (!found) return sendError(res, 404, 'Usuário não encontrado.')

    const matches = await bcrypt.compare(currentPassword, String(found.passwordHash ?? ''))
    if (!matches) {
      return sendError(res, 400, 'Senha atual incorreta.', { code: 'INVALID_CURRENT_PASSWORD' })
    }

    const passwordHash = await bcrypt.hash(newPassword, 10)
    await tb_users.updateOne(
      { id: userId },
      { $set: { passwordHash, resetTokenHash: null, resetTokenExpires: null } },
    )

    return sendData(res, { message: 'Senha atualizada com sucesso.' })
  }

  static async deleteMe(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const found = await tb_users.findOne({ id: userId }).lean()

    await Promise.all([
      tb_socialAccounts.deleteMany({ userId }),
      tb_automationRules.deleteMany({ userId }),
      tb_shortLinks.deleteMany({ userId }),
      tb_linkClicks.deleteMany({ userId }),
      tb_interactionLogs.deleteMany({ userId }),
      tb_broadcasts.deleteMany({ userId }),
      tb_broadcastRecipients.deleteMany({ userId }),
      tb_broadcastQueue.deleteMany({ userId }),
      tb_usagePeriods.deleteMany({ userId }),
      tb_subscriptions.deleteMany({ userId }),
      tb_orders.deleteMany({ userId }),
    ])
    await tb_users.deleteOne({ id: userId })

    if (found) {
      notifyAdmin('Conta excluída', [
        ['Nome', String(found.name ?? '')],
        ['E-mail', String(found.email ?? '')],
        ['Plano', planLabel(String(found.plan ?? 'free'))],
        ['Criada em', found.createdAt ? new Date(found.createdAt).toLocaleDateString('pt-BR') : '-'],
        ['Origem', 'exclusão pelo próprio usuário'],
      ])
    }

    return sendData(res, { message: 'Conta removida.' })
  }

  static async updatePreferences(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const patch: Record<string, unknown> = {}
    const body = req.body as Record<string, unknown>
    if ('weeklyEmailEnabled' in body) {
      if (typeof body['weeklyEmailEnabled'] !== 'boolean') {
        return sendError(res, 400, 'Campo weeklyEmailEnabled inválido.')
      }
      patch['weeklyEmailEnabled'] = body['weeklyEmailEnabled']
    }

    if (Object.keys(patch).length === 0) return sendError(res, 400, 'Nada para atualizar.')

    const updated = await tb_users.findOneAndUpdate({ id: userId }, { $set: patch }, { new: true }).lean()
    if (!updated) return sendError(res, 404, 'Usuário não encontrado.')
    return sendData(res, toPublicUser(updated as unknown as UserRecord))
  }

  static async privacySummary(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const [user, accounts, automations, links, clicks, interactions, logs] = await Promise.all([
      tb_users.findOne({ id: userId }).lean(),
      tb_socialAccounts.countDocuments({ userId }),
      tb_automationRules.countDocuments({ userId }),
      tb_shortLinks.countDocuments({ userId }),
      tb_linkClicks.countDocuments({ userId }),
      tb_interactionLogs.countDocuments({ userId }),
      tb_interactionLogs.countDocuments({ userId }),
    ])
    if (!user) return sendError(res, 404, 'Usuário não encontrado.')

    return sendData(res, {
      user: {
        name: user.name,
        email: user.email,
        plan: normalizePlanCode(user.plan),
        createdAt: user.createdAt,
      },
      counts: {
        socialAccounts: accounts,
        automations,
        shortLinks: links,
        linkClicks: clicks,
        interactions,
        logs,
      },
      stored: [
        'Nome e e-mail da conta',
        'Contas sociais conectadas (ID, @usuário e token criptografado)',
        'Automações, links curtos, cliques e histórico de interações',
        'Plano e status da assinatura',
      ],
      notStored: [
        'Senha do Instagram/Facebook ou da sua conta Meta',
        'IP puro dos cliques (guardamos apenas um hash)',
        'Conteúdo de mensagens que não foram geradas pelas suas automações',
      ],
    })
  }

  static async myData(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const bundle = await buildUserDataBundle(userId)
    if (!bundle) return sendError(res, 404, 'Usuário não encontrado.')
    return sendData(res, bundle)
  }

  static async listAll(_req: Request, res: Response): Promise<Response> {
    const users = await tb_users.find().sort({ createdAt: -1 }).limit(500).lean()

    return sendData(
      res,
      users.map((user) => toAdminUser(user as unknown as UserRecord)),
    )
  }

  static async create(req: Request, res: Response): Promise<Response> {
    const name = str(req.body['name'])
    const email = str(req.body['email']).toLowerCase()
    const planInput = resolveAdminPlanInput(req.body)
    if (planInput.error) return sendError(res, 400, planInput.error)
    const plan = planInput.plan
    const giftPlan = planInput.giftPlan
    const giftDays = parseGiftDaysInput(req.body['giftDays'])
    if (giftDays.error) return sendError(res, 400, giftDays.error)
    let type: 'user' | 'admin' = str(req.body['type']) === 'admin' ? 'admin' : 'user'
    // Gift (cortesia) nunca tem acesso administrativo.
    if (giftPlan || (plan !== 'free' && bool(req.body['gift'], false))) type = 'user'

    if (name.length < 2) return sendError(res, 400, 'Informe o nome do usuário.')
    if (!isEmail(email)) return sendError(res, 400, 'Informe um e-mail válido.')
    if (!(await planExists(plan))) return sendError(res, 400, 'Informe um plano válido.')
    if (!USER_TYPES.includes(type)) return sendError(res, 400, 'Tipo inválido.')

    const existing = await tb_users.findOne({ email }).lean()
    if (existing) return sendError(res, 409, 'Já existe uma conta com este e-mail.')

    // O plano atribuído pelo admin é Gift (cortesia com validade em dias) por
    // padrão; `gift: false` cria um usuário que precisará de assinatura paga.
    // Admin nunca recebe validade de Gift (não é cortesia).
    const gift = type !== 'admin' && plan !== 'free' && (giftPlan || bool(req.body['gift'], true))
    const accessExpiresAt = gift
      ? giftDays.provided
        ? giftDays.days === null
          ? null
          : expiryFromDays(giftDays.days)
        : expiryFromDays(GIFT_DEFAULT_DAYS)
      : null

    // A conta nasce pendente: só é ativada quando o usuário valida o e-mail.
    // Nenhuma senha utilizável é criada agora; a senha é gerada e enviada por
    // e-mail no momento da validação.
    const placeholderPassword = generatePassword(24)
    const passwordHash = await bcrypt.hash(placeholderPassword, 10)
    const verificationToken = crypto.randomBytes(32).toString('hex')
    const verificationTokenHash = crypto.createHash('sha256').update(verificationToken).digest('hex')
    const verificationExpires = new Date(Date.now() + 30 * 60 * 1000)

    const created = await tb_users.create({
      name,
      email,
      passwordHash,
      type,
      status: 'inactive',
      plan,
      emailVerified: false,
      emailVerificationTokenHash: verificationTokenHash,
      emailVerificationExpires: verificationExpires,
      manualAccess: type !== 'admin' && gift,
      accessExpiresAt,
      accessExpiredAt: null,
      planExpiryNotifiedFor: null,
      planSource: 'admin',
      planUpdatedAt: new Date(),
    })

    const verificationUrl = `${env.APP_URL.replace(/\/$/, '')}/validate?token=${verificationToken}`
    let verificationSent = false
    try {
      const result = await sendEmailVerificationEmail(email, name, verificationUrl)
      verificationSent = result.delivered
    } catch (error) {
      console.error(
        '[admin] falha ao enviar e-mail de ativação:',
        error instanceof Error ? error.message : String(error),
      )
    }

    notifyAdmin('Novo cadastro (via painel admin)', [
      ['Nome', name],
      ['E-mail', email],
      ['Plano', planLabel(plan)],
      ['Tipo', type],
      ['Status', 'pendente de validação de e-mail'],
      ['E-mail de ativação', verificationSent ? 'enviado' : 'não enviado'],
      ['Origem', 'painel admin (create)'],
    ])

    const response: Record<string, unknown> = {
      ...toAdminUser(created.toObject() as unknown as UserRecord),
      verificationSent,
    }
    if (!isProduction && !verificationSent) response['verificationUrl'] = verificationUrl
    return sendData(res, response, 201)
  }

  static async update(req: Request, res: Response): Promise<Response> {
    const userId = str(req.params['userId'])
    const found = await tb_users.findOne({ id: userId }).lean()
    if (!found) return sendError(res, 404, 'Usuário não encontrado.')

    const patch: Record<string, unknown> = {}
    const sendCredentials = bool(req.body['sendCredentials'], false)
    const wantsGenerate = bool(req.body['generatePassword'], false)
    let generatedPassword: string | null = null
    let newPassword: string | null = null

    if ('name' in req.body) {
      const name = str(req.body['name'])
      if (name.length < 2) return sendError(res, 400, 'Informe o nome do usuário.')
      patch['name'] = name
    }

    if ('email' in req.body) {
      const email = str(req.body['email']).toLowerCase()
      if (!isEmail(email)) return sendError(res, 400, 'Informe um e-mail válido.')
      const duplicate = await tb_users.findOne({ email, id: { $ne: userId } }).lean()
      if (duplicate) return sendError(res, 409, 'Já existe uma conta com este e-mail.')
      patch['email'] = email
    }

    const providedPassword = str(req.body['password'])
    if (providedPassword) {
      if (providedPassword.length < 8) {
        return sendError(res, 400, 'A senha deve ter pelo menos 8 caracteres.')
      }
      newPassword = providedPassword
    } else if (wantsGenerate || sendCredentials) {
      // Gerar senha forte quando o admin pediu geração/envio sem digitar uma.
      newPassword = generatePassword(14)
      generatedPassword = newPassword
    }

    if (newPassword) {
      patch['passwordHash'] = await bcrypt.hash(newPassword, 10)
      // Qualquer troca de senha invalida links de recuperação pendentes.
      patch['resetTokenHash'] = null
      patch['resetTokenExpires'] = null
    }

    const giftDaysInput = parseGiftDaysInput(req.body['giftDays'])
    if (giftDaysInput.error) return sendError(res, 400, giftDaysInput.error)

    if ('plan' in req.body) {
      const planInput = resolveAdminPlanInput(req.body)
      if (planInput.error) return sendError(res, 400, planInput.error)
      const plan = planInput.plan
      const giftPlan = planInput.giftPlan
      if (!(await planExists(plan))) return sendError(res, 400, 'Informe um plano válido.')
      if (giftPlan && userId === req.auth?.sub) {
        return sendError(res, 400, 'Você não pode remover o próprio acesso de administrador.')
      }
      const now = new Date()
      const previousPlan = normalizePlanCode(String(found.plan ?? 'free'))
      const planChanged = plan !== previousPlan
      const previousGiftExpiresAt = found.accessExpiresAt ? new Date(found.accessExpiresAt) : null
      const previousGiftExpired =
        previousPlan !== 'free' &&
        previousGiftExpiresAt !== null &&
        previousGiftExpiresAt.getTime() <= now.getTime()
      // Um Gift já vencido continua sendo Gift (com a mesma data passada) até
      // o admin informar novos dias ou outro plano.
      const previousGift =
        previousPlan !== 'free' && (found.manualAccess === true || previousGiftExpired)
      // Gift (cortesia): pseudo-plano `gift`/`giftPlan`, flag `gift` explícita;
      // se omitido, preserva o status atual ao editar o mesmo plano e marca
      // como Gift ao trocar de plano.
      const giftRequested = giftPlan
        ? plan !== 'free'
        : 'gift' in req.body
          ? plan !== 'free' && bool(req.body['gift'], false)
          : planChanged
            ? plan !== 'free'
            : previousGift
      const manualAccess = plan !== 'free' && giftRequested
      const change = classifyPlanChange(previousPlan, plan)
      if (change) {
        notifyAdmin(change, [
          ['Nome', String(found.name ?? '')],
          ['E-mail', String(found.email ?? '')],
          ['Plano anterior', planLabel(previousPlan)],
          ['Plano atual', planLabel(plan)],
          ['Gift (cortesia)', manualAccess ? 'sim' : 'não'],
          ['Origem', 'painel admin (update)'],
        ])
      }
      patch['plan'] = plan
      patch['manualAccess'] = manualAccess
      patch['planSource'] = 'admin'
      patch['planUpdatedAt'] = now
      if (manualAccess) {
        if (giftDaysInput.provided) {
          // Novos dias: recalcula a validade e encerra o estado de vencido.
          patch['accessExpiresAt'] =
            giftDaysInput.days === null ? null : expiryFromDays(giftDaysInput.days, now)
          patch['accessExpiredAt'] = null
          patch['planExpiryNotifiedFor'] = null
        } else if (previousGift) {
          // Mantém a data de expiração atual (edição sem informar novos dias).
          patch['accessExpiresAt'] = previousGiftExpiresAt
          patch['accessExpiredAt'] = previousGiftExpired
            ? (found.accessExpiredAt ?? now)
            : null
        } else {
          patch['accessExpiresAt'] = expiryFromDays(GIFT_DEFAULT_DAYS, now)
          patch['accessExpiredAt'] = null
          patch['planExpiryNotifiedFor'] = null
        }
      } else if (plan === 'free' && !planChanged && found.accessExpiredAt) {
        // Edição comum de quem já estava sem plano por vencimento: preserva o
        // estado "Plano vencido" (modal/aviso continuam fazendo sentido).
        patch['accessExpiresAt'] = previousGiftExpiresAt
        patch['accessExpiredAt'] = found.accessExpiredAt
      } else {
        patch['accessExpiresAt'] = null
        patch['accessExpiredAt'] = null
        patch['planExpiryNotifiedFor'] = null
      }
      if (giftPlan || (manualAccess && bool(req.body['gift'], false))) patch['type'] = 'user'
    } else if ('gift' in req.body) {
      const now = new Date()
      const previousPlan = normalizePlanCode(String(found.plan ?? 'free'))
      const previousGiftExpiresAt = found.accessExpiresAt ? new Date(found.accessExpiresAt) : null
      const previousGiftExpired =
        previousPlan !== 'free' &&
        previousGiftExpiresAt !== null &&
        previousGiftExpiresAt.getTime() <= now.getTime()
      const previousGift =
        previousPlan !== 'free' && (found.manualAccess === true || previousGiftExpired)
      const manualAccess = previousPlan !== 'free' && bool(req.body['gift'], false)
      patch['manualAccess'] = manualAccess
      patch['planUpdatedAt'] = now
      if (manualAccess) {
        patch['planSource'] = 'admin'
        if (giftDaysInput.provided) {
          patch['accessExpiresAt'] =
            giftDaysInput.days === null ? null : expiryFromDays(giftDaysInput.days, now)
          patch['accessExpiredAt'] = null
          patch['planExpiryNotifiedFor'] = null
        } else if (previousGift) {
          patch['accessExpiresAt'] = previousGiftExpiresAt
          patch['accessExpiredAt'] = previousGiftExpired
            ? (found.accessExpiredAt ?? now)
            : null
        } else {
          patch['accessExpiresAt'] = expiryFromDays(GIFT_DEFAULT_DAYS, now)
          patch['accessExpiredAt'] = null
          patch['planExpiryNotifiedFor'] = null
        }
      } else {
        patch['accessExpiresAt'] = null
        patch['accessExpiredAt'] = null
        patch['planExpiryNotifiedFor'] = null
      }
    } else if (giftDaysInput.provided) {
      const now = new Date()
      const currentPlan = normalizePlanCode(String(found.plan ?? 'free'))
      const currentExpiry = found.accessExpiresAt ? new Date(found.accessExpiresAt) : null
      const currentGiftExpired =
        currentPlan !== 'free' &&
        currentExpiry !== null &&
        currentExpiry.getTime() <= now.getTime()
      if (!isPaidPlan(currentPlan) || (found.manualAccess !== true && !currentGiftExpired)) {
        return sendError(res, 400, 'Os dias de validade só valem para um Gift ativo ou vencido.')
      }
      if (found.manualAccess !== true) {
        // Estender um Gift vencido volta a liberá-lo manualmente.
        patch['manualAccess'] = true
        patch['planSource'] = 'admin'
      }
      patch['accessExpiresAt'] =
        giftDaysInput.days === null ? null : expiryFromDays(giftDaysInput.days, now)
      patch['accessExpiredAt'] = null
      patch['planExpiryNotifiedFor'] = null
      patch['planUpdatedAt'] = now
    }

    if ('type' in req.body) {
      const type = str(req.body['type'])
      if (!USER_TYPES.includes(type)) return sendError(res, 400, 'Tipo inválido.')
      if (type === 'user' && userId === req.auth?.sub) {
        return sendError(res, 400, 'Você não pode remover o próprio acesso de administrador.')
      }
      // Gift (Pro) nunca pode ter acesso administrativo.
      const giftInPlanBody =
        resolveAdminPlanInput(req.body).giftPlan ||
        (normalizePlanCode(str(req.body['plan'])) !== 'free' && bool(req.body['gift'], false))
      patch['type'] = giftInPlanBody ? 'user' : type
    }

    if ('status' in req.body) {
      const status = str(req.body['status'])
      if (!USER_STATUSES.includes(status as 'active' | 'inactive' | 'blocked')) {
        return sendError(res, 400, 'Status inválido.')
      }
      if (status !== 'active' && userId === req.auth?.sub) {
        return sendError(res, 400, 'Você não pode desativar a própria conta.')
      }
      patch['status'] = status
    }

    const updated = await tb_users.findOneAndUpdate({ id: userId }, { $set: patch }, { new: true }).lean()
    if (!updated) return sendError(res, 404, 'Usuário não encontrado.')
    const updatedUser = updated as unknown as UserRecord
    if ('plan' in req.body || 'gift' in req.body || 'giftDays' in req.body || 'status' in req.body) {
      await deactivateAutomationsIfNoAccess(userId)
    }

    const credentialsEmail =
      sendCredentials && newPassword
        ? await deliverCredentials({
            name: updatedUser.name,
            email: updatedUser.email,
            password: newPassword,
            plan: String(updatedUser.plan ?? 'free'),
          })
        : null

    const response: Record<string, unknown> = { ...toAdminUser(updatedUser) }
    if (generatedPassword) response['generatedPassword'] = generatedPassword
    if (credentialsEmail) response['credentialsEmail'] = credentialsEmail
    return sendData(res, response)
  }

  static async setType(req: Request, res: Response): Promise<Response> {
    const userId = str(req.params['userId'])
    const type = str(req.body['type'])
    if (!USER_TYPES.includes(type)) return sendError(res, 400, 'Tipo inválido.')

    const found = await tb_users.findOne({ id: userId }).lean()
    if (!found) return sendError(res, 404, 'Usuário não encontrado.')
    if (type === 'user' && userId === req.auth?.sub) {
      return sendError(res, 400, 'Você não pode remover o próprio acesso de administrador.')
    }

    const updated = await tb_users
      .findOneAndUpdate({ id: userId }, { $set: { type } }, { new: true })
      .lean()
    if (!updated) return sendError(res, 404, 'Usuário não encontrado.')

    notifyAdmin(type === 'admin' ? 'Usuário promovido a admin' : 'Admin rebaixado para usuário', [
      ['Nome', String(found.name ?? '')],
      ['E-mail', String(found.email ?? '')],
      ['Tipo', type],
      ['Origem', 'painel admin (setType)'],
    ])

    return sendData(res, toAdminUser(updated as unknown as UserRecord))
  }

  static async setStatus(req: Request, res: Response): Promise<Response> {
    const userId = str(req.params['userId'])
    const status = str(req.body['status'])
    if (!USER_STATUSES.includes(status as 'active' | 'inactive' | 'blocked')) {
      return sendError(res, 400, 'Status inválido.')
    }
    if (status !== 'active' && userId === req.auth?.sub) {
      return sendError(res, 400, 'Você não pode desativar a própria conta.')
    }

    const found = await tb_users.findOne({ id: userId }).lean()
    if (!found) return sendError(res, 404, 'Usuário não encontrado.')

    const updated = await tb_users
      .findOneAndUpdate({ id: userId }, { $set: { status } }, { new: true })
      .lean()
    if (!updated) return sendError(res, 404, 'Usuário não encontrado.')
    // Conta desativada deixa de executar automações (reativação manual ao
    // voltar a ficar ativa).
    if (status !== 'active') await deactivateUserAutomations(userId)

    return sendData(res, toAdminUser(updated as unknown as UserRecord))
  }

  static async setPassword(req: Request, res: Response): Promise<Response> {
    const userId = str(req.params['userId'])
    const providedPassword = str(req.body['newPassword']) || str(req.body['password'])
    const sendEmail = bool(req.body['sendEmail'], false) || bool(req.body['sendCredentials'], false)
    const wantsGenerate = bool(req.body['generate'], false) || bool(req.body['generatePassword'], false)

    if (providedPassword && providedPassword.length < 8) {
      return sendError(res, 400, 'A nova senha deve ter pelo menos 8 caracteres.')
    }
    if (!providedPassword && !wantsGenerate && !sendEmail) {
      return sendError(res, 400, 'Informe a nova senha ou peça para gerar uma automaticamente.')
    }

    const found = await tb_users.findOne({ id: userId }).lean()
    if (!found) return sendError(res, 404, 'Usuário não encontrado.')

    const generated = !providedPassword
    const password = providedPassword || generatePassword(14)
    const passwordHash = await bcrypt.hash(password, 10)
    await tb_users.updateOne(
      { id: userId },
      { $set: { passwordHash, resetTokenHash: null, resetTokenExpires: null } },
    )

    const user = found as unknown as UserRecord
    const credentialsEmail = sendEmail
      ? await deliverCredentials({
          name: user.name,
          email: user.email,
          password,
          plan: String(user.plan ?? 'free'),
        })
      : null

    notifyAdmin('Senha redefinida pelo painel admin', [
      ['Nome', user.name],
      ['E-mail', user.email],
      ['Senha', generated ? 'gerada automaticamente' : 'definida pelo admin'],
      ['Credenciais por e-mail', credentialsEmail?.delivered ? 'enviadas' : 'não enviadas'],
    ])

    const response: Record<string, unknown> = {
      message: sendEmail
        ? 'Senha atualizada e credenciais enviadas quando o e-mail está disponível.'
        : 'Senha atualizada. Informe a nova senha ao usuário por um canal seguro.',
    }
    if (generated) response['generatedPassword'] = password
    if (credentialsEmail) response['credentialsEmail'] = credentialsEmail
    return sendData(res, response)
  }

  static async setPlan(req: Request, res: Response): Promise<Response> {
    const userId = str(req.params['userId'])
    const planInput = resolveAdminPlanInput(req.body)
    if (planInput.error) return sendError(res, 400, planInput.error)
    const plan = planInput.plan
    const giftPlan = planInput.giftPlan
    const giftDays = parseGiftDaysInput(req.body['giftDays'])
    if (giftDays.error) return sendError(res, 400, giftDays.error)

    if (!(await planExists(plan))) return sendError(res, 400, 'Informe um plano válido.')

    const before = await tb_users.findOne({ id: userId }).lean()
    if (!before) return sendError(res, 404, 'Usuário não encontrado.')
    if (giftPlan && userId === req.auth?.sub) {
      return sendError(res, 400, 'Você não pode remover o próprio acesso de administrador.')
    }
    const now = new Date()
    const previousPlan = normalizePlanCode(String(before.plan ?? 'free'))
    const planChanged = plan !== previousPlan
    const previousExpiry = before.accessExpiresAt ? new Date(before.accessExpiresAt) : null
    const previousGiftExpired =
      previousPlan !== 'free' &&
      previousExpiry !== null &&
      previousExpiry.getTime() <= now.getTime()
    const previousGift =
      previousPlan !== 'free' && (before.manualAccess === true || previousGiftExpired)
    const beforeNoPlan = !isPaidPlan(previousPlan)
    // Gift (cortesia): pseudo-plano `gift` (espelha `giftPlan` ou Pro),
    // `gift: true` explícito; se omitido, preserva o Gift atual e concede como
    // Gift ao atribuir um plano pago a quem estava sem plano. Trocar o tier de
    // um assinante pagante NÃO o transforma em Gift.
    const gift = giftPlan
      ? plan !== 'free'
      : 'gift' in req.body
        ? plan !== 'free' && bool(req.body['gift'], false)
        : plan !== 'free' && (previousGift || (planChanged && beforeNoPlan))

    const patch: Record<string, unknown> = {
      plan,
      manualAccess: gift,
      planSource: 'admin',
      planUpdatedAt: now,
    }
    if (gift) {
      if (giftDays.provided) {
        patch['accessExpiresAt'] =
          giftDays.days === null ? null : expiryFromDays(giftDays.days, now)
        patch['accessExpiredAt'] = null
        patch['planExpiryNotifiedFor'] = null
      } else if (previousGift) {
        // Mantém a data e o estado de vencimento atuais do Gift (mesma regra
        // do PUT: só informar novos dias renova um Gift vencido).
        patch['accessExpiresAt'] = previousExpiry
        patch['accessExpiredAt'] = previousGiftExpired
          ? (before.accessExpiredAt ?? now)
          : null
      } else {
        patch['accessExpiresAt'] = expiryFromDays(GIFT_DEFAULT_DAYS, now)
        patch['accessExpiredAt'] = null
        patch['planExpiryNotifiedFor'] = null
      }
    } else {
      patch['accessExpiresAt'] = null
      patch['accessExpiredAt'] = null
      patch['planExpiryNotifiedFor'] = null
    }
    // Gift (cortesia) nunca tem acesso administrativo.
    if (giftPlan) patch['type'] = 'user'

    const updated = await tb_users
      .findOneAndUpdate({ id: userId }, { $set: patch }, { new: true })
      .lean()

    if (!updated) return sendError(res, 404, 'Usuário não encontrado.')
    await deactivateAutomationsIfNoAccess(userId)

    const change = classifyPlanChange(previousPlan, plan)
    if (change) {
      notifyAdmin(change, [
        ['Nome', String(updated.name ?? '')],
        ['E-mail', String(updated.email ?? '')],
        ['Plano anterior', planLabel(previousPlan)],
        ['Plano atual', planLabel(plan)],
        ['Gift (cortesia)', gift ? 'sim' : 'não'],
        ['Origem', 'painel admin (setPlan)'],
      ])
    }

    return sendData(res, toAdminUser(updated as unknown as UserRecord))
  }
}
