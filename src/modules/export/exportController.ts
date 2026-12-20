import type { Request, Response } from 'express'
import tb_users from '../../domains/schemas/tb_users.ts'
import tb_socialAccounts from '../../domains/schemas/tb_socialAccounts.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import tb_shortLinks from '../../domains/schemas/tb_shortLinks.ts'
import tb_linkClicks from '../../domains/schemas/tb_linkClicks.ts'
import tb_interactionLogs from '../../domains/schemas/tb_interactionLogs.ts'
import tb_usagePeriods from '../../domains/schemas/tb_usagePeriods.ts'
import tb_orders from '../../domains/schemas/tb_orders.ts'
import tb_subscriptions from '../../domains/schemas/tb_subscriptions.ts'
import { authUserId, sendData, sendError } from '../../helpers/http.ts'
import { getPlanAccess } from '../plans/planAccessService.ts'
import { normalizePlanCode } from '../../constants/planAccess.ts'

/** Monta a cópia completa dos dados do usuário (sem checar plano). */
export async function buildUserDataBundle(userId: string) {
  const [
    user,
    socialAccounts,
    automationRules,
    shortLinks,
    linkClicks,
    interactionLogs,
    usagePeriods,
    orders,
    subscription,
  ] = await Promise.all([
    tb_users.findOne({ id: userId }).lean(),
    tb_socialAccounts.find({ userId }).sort({ createdAt: 1 }).lean(),
    tb_automationRules.find({ userId }).sort({ createdAt: 1 }).lean(),
    tb_shortLinks.find({ userId }).sort({ createdAt: 1 }).lean(),
    tb_linkClicks.find({ userId }).sort({ clickedAt: 1 }).limit(10_000).lean(),
    tb_interactionLogs.find({ userId }).sort({ createdAt: 1 }).limit(10_000).lean(),
    tb_usagePeriods.find({ userId }).sort({ periodKey: 1 }).lean(),
    tb_orders.find({ userId }).sort({ createdAt: 1 }).lean(),
    tb_subscriptions.findOne({ userId }).sort({ createdAt: -1 }).lean(),
  ])

  if (!user) return null

  return {
    generatedAt: new Date().toISOString(),
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      type: user.type ?? 'user',
      role: user.type ?? 'user',
      plan: normalizePlanCode(user.plan),
      createdAt: user.createdAt,
    },
    // Tokens nunca saem na exportação.
    socialAccounts: socialAccounts.map(({ accessTokenEnc: _token, refreshTokenEnc: _refresh, ...account }) => account),
    automationRules,
    shortLinks,
    linkClicks,
    interactionLogs,
    usagePeriods,
    orders,
    subscription: subscription
      ? {
          provider: subscription.provider,
          planType: normalizePlanCode(subscription.planType),
          status: subscription.status,
          currentPeriodStart: subscription.currentPeriodStart,
          currentPeriodEnd: subscription.currentPeriodEnd,
          cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        }
      : null,
  }
}

export default class ExportController {
  /** O FRONT usa isto para habilitar/desabilitar os botões sem adivinhar o plano. */
  static async capabilities(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const access = await getPlanAccess(userId)
    return sendData(res, {
      plan: access.plan,
      billingPlan: access.billingPlan,
      planName: access.planName,
      isPaid: access.isPaid,
      isAdmin: access.isAdmin,
      expired: access.expired,
      canExport: access.canExport,
      resources: access.resources,
      formats: ['pdf', 'csv', 'xlsx'],
      requiredPlans: ['criador', 'pro', 'agencia'],
      subscriptionStatus: access.subscriptionStatus,
      currentPeriodEnd: access.currentPeriodEnd,
    })
  }

  /**
   * Exportação completa: todos os dados do usuário em um único payload.
   * A checagem de plano acontece no middleware E aqui (defesa em profundidade).
   */
  static async all(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const access = await getPlanAccess(userId)
    if (!access.canExport || access.resources.exportData !== true) {
      return sendError(res, 403, 'A exportação completa está disponível nos planos Criador, Pro e Agência.')
    }

    const bundle = await buildUserDataBundle(userId)
    if (!bundle) return sendError(res, 404, 'Usuário não encontrado.')
    return sendData(res, bundle)
  }
}
