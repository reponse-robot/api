import type { NextFunction, Request, Response } from 'express'
import tb_users from '../../domains/schemas/tb_users.ts'
import tb_plans from '../../domains/schemas/tb_plans.ts'
import tb_subscriptions, { type ISubscription } from '../../domains/schemas/tb_subscriptions.ts'
import tb_usagePeriods from '../../domains/schemas/tb_usagePeriods.ts'
import { authUserId, currentMonth, monthRange, sendError } from '../../helpers/http.ts'
import {
  NO_PLAN_CODE,
  PLAN_RESOURCE_LABELS,
  defaultMaxAccountsForPlan,
  defaultQuotaForPlan,
  defaultResourcesForPlan,
  fillPlanResources,
  isPaidPlan,
  normalizePlanCode,
  planLabel,
  quotaStateFor,
  quotaUsagePercentFor,
  type PlanResource,
  type PlanResources,
  type QuotaState,
} from '../../constants/planAccess.ts'

export const SUBSCRIPTION_GRACE_MS = 24 * 60 * 60 * 1000

export interface PlanAccess {
  /** Plano efetivo para acesso (vira `free` = sem plano quando não há assinatura válida). */
  plan: string
  /** Plano salvo no usuário (pode ser pago mesmo com acesso efetivo sem plano). */
  billingPlan: string
  planName: string | null
  isPaid: boolean
  isAdmin: boolean
  /** Plano concedido como cortesia (Gift) pelo admin: expira em `expiresAt` se definido. */
  isGift: boolean
  /** Assinatura paga vencida/ausente ou Gift expirado: sem acesso até renovar. */
  expired: boolean
  /** Data de vencimento do acesso (Gift ou assinatura), quando houver. */
  expiresAt: Date | null
  resources: PlanResources
  canExport: boolean
  source: 'default' | 'admin' | 'webhook' | 'unknown'
  subscriptionStatus: string | null
  currentPeriodEnd: Date | null
  /** Cota mensal de execuções (1 execução = 1 comentário processado) do plano efetivo. */
  monthlyQuota: number
  /** Execuções já consumidas no mês corrente. */
  monthlyActionsUsed: number
  monthlyActionsRemaining: number
  /** Percentual de uso da cota (0–100, uma casa decimal). */
  monthlyUsagePercent: number
  /** Alerta de cota no estilo ManyChat: ok / 70% / 90% / 100%. */
  quotaState: QuotaState
  /** Limite de contas sociais conectadas no plano efetivo. */
  maxSocialAccounts: number
}

/** Uma assinatura concede acesso agora? (mesma ideia do projeto modelo) */
export function subscriptionGrantsAccess(subscription: ISubscription | null, now = new Date()): boolean {
  if (!subscription) return false
  const periodEnd = subscription.currentPeriodEnd

  if (subscription.status === 'canceled') {
    return subscription.cancelAtPeriodEnd && periodEnd !== null && periodEnd.getTime() > now.getTime()
  }

  if (!['active', 'trialing', 'past_due'].includes(subscription.status)) return false
  if (!periodEnd) return false
  return periodEnd.getTime() + SUBSCRIPTION_GRACE_MS > now.getTime()
}

function allowAll(resources: PlanResources): PlanResources {
  const allowed = { ...resources }
  for (const key of Object.keys(allowed) as PlanResource[]) allowed[key] = true
  return allowed
}

/**
 * Resolve o acesso do usuário a partir do tipo (admin/user), do plano salvo e
 * da assinatura mais recente. O banco é a fonte — nunca o token JWT.
 *
 * Modelo de gestão (adaptado da ferramenta mais conhecida do mercado):
 * - Admin tem todos os recursos liberados (exceto exportData, que segue o
 *   plano dele) e nunca é rebaixado por webhook.
 * - Assinatura paga válida (ou liberação manual do admin) → recursos, cota de
 *   execuções e limite de contas do plano.
 * - Sem plano (`free` sentinela) ou assinatura vencida/revogada → paywall:
 *   NENHUM recurso, cota 0 e 0 contas. Não existe plano gratuito.
 */
export async function getPlanAccess(userId: string): Promise<PlanAccess> {
  const period = currentMonth()
  const now = new Date()
  const user = await tb_users.findOne({ id: userId }).lean()
  if (!user) {
    const resources = defaultResourcesForPlan(NO_PLAN_CODE)
    return {
      plan: NO_PLAN_CODE,
      billingPlan: NO_PLAN_CODE,
      planName: 'Sem plano',
      isPaid: false,
      isAdmin: false,
      isGift: false,
      expired: false,
      expiresAt: null,
      resources,
      canExport: false,
      source: 'unknown',
      subscriptionStatus: null,
      currentPeriodEnd: null,
      monthlyQuota: 0,
      monthlyActionsUsed: 0,
      monthlyActionsRemaining: 0,
      monthlyUsagePercent: 0,
      quotaState: 'none',
      maxSocialAccounts: 0,
    }
  }

  const isAdmin = user.type === 'admin'
  const billingPlan = normalizePlanCode(user.plan)
  const noPlan = billingPlan === NO_PLAN_CODE

  const [planDoc, subscription, usage] = await Promise.all([
    noPlan ? Promise.resolve(null) : tb_plans.findOne({ code: billingPlan }).lean(),
    tb_subscriptions.findOne({ userId }).sort({ createdAt: -1 }).lean(),
    tb_usagePeriods.findOne({ userId, periodKey: period }).lean(),
  ])

  const planResources = noPlan
    ? defaultResourcesForPlan(NO_PLAN_CODE)
    : fillPlanResources(planDoc?.resources, defaultResourcesForPlan(billingPlan))
  const planQuota = noPlan ? 0 : planDoc?.monthlyQuota ?? defaultQuotaForPlan(billingPlan)
  const planMaxAccounts = noPlan
    ? 0
    : planDoc?.maxSocialAccounts ?? defaultMaxAccountsForPlan(billingPlan)
  const planName = planDoc?.name ?? (noPlan ? 'Sem plano' : planLabel(billingPlan))

  const withUsage = (
    base: Omit<
      PlanAccess,
      'monthlyActionsUsed' | 'monthlyActionsRemaining' | 'monthlyQuota' | 'monthlyUsagePercent' | 'quotaState'
    >,
    quota: number,
  ): PlanAccess => {
    const safeQuota = Math.max(0, Number.isFinite(quota) ? quota : 0)
    const used = Math.max(0, usage?.actionsUsed ?? 0)
    return {
      ...base,
      monthlyQuota: safeQuota,
      monthlyActionsUsed: used,
      monthlyActionsRemaining: Math.max(0, safeQuota - used),
      monthlyUsagePercent: quotaUsagePercentFor(used, safeQuota),
      quotaState: quotaStateFor(used, safeQuota),
    }
  }

  // Conta desativada/pendente (status blocked/inactive) não usa recursos,
  // mesmo que ainda tenha plano, assinatura ou privilégio administrativo.
  const suspended = user.status === 'blocked' || user.status === 'inactive'

  if (isAdmin && !suspended) {
    // Admin nunca paga e tem TODOS os recursos liberados (inclui exportação).
    const resources = allowAll(planResources)
    // Mesmo que o admin esteja no sentinela `free` ou em plano sem cota,
    // o acesso administrativo continua ilimitado na prática (o worker não
    // consome cota para admin; usamos a cota do Pro como referência de UI).
    const adminQuota = planQuota > 0 ? planQuota : defaultQuotaForPlan('pro')
    const adminMaxAccounts = planMaxAccounts > 0 ? planMaxAccounts : defaultMaxAccountsForPlan('pro')
    return withUsage(
      {
        plan: noPlan ? 'admin' : billingPlan,
        billingPlan,
        planName: planName,
        isPaid: true,
        isAdmin: true,
        isGift: false,
        expired: false,
        expiresAt: null,
        resources,
        canExport: true,
        source: 'admin',
        subscriptionStatus: subscription?.status ?? null,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        maxSocialAccounts: adminMaxAccounts,
      },
      adminQuota,
    )
  }

  const paid = isPaidPlan(billingPlan)
  const manual = user.manualAccess === true
  const accessExpiresAt = user.accessExpiresAt ? new Date(user.accessExpiresAt) : null
  // `accessExpiresAt` só é gravado em Gift: mesmo depois que a rotina zera
  // `manualAccess`, a data vencida continua indicando Gift expirado.
  const giftExpired =
    paid && accessExpiresAt !== null && accessExpiresAt.getTime() <= now.getTime()
  const giftActive = paid && manual && !giftExpired
  const validSubscription = !suspended && subscriptionGrantsAccess(subscription, now)

  if (paid && !suspended && (giftActive || validSubscription)) {
    return withUsage(
      {
        plan: billingPlan,
        billingPlan,
        planName,
        isPaid: true,
        isAdmin: false,
        isGift: giftActive,
        expired: false,
        expiresAt: giftActive
          ? accessExpiresAt
          : subscription?.currentPeriodEnd
            ? new Date(subscription.currentPeriodEnd)
            : null,
        resources: planResources,
        canExport: planResources.exportData === true,
        source: user.planSource ?? 'default',
        subscriptionStatus: subscription?.status ?? null,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        maxSocialAccounts: planMaxAccounts,
      },
      planQuota,
    )
  }

  // Sem plano OU plano pago sem pagamento válido (vencido/revogado) OU Gift
  // expirado: paywall total — nenhum recurso, cota 0, 0 contas. Não existe Free.
  return withUsage(
    {
      plan: NO_PLAN_CODE,
      billingPlan,
      planName: 'Sem plano',
      isPaid: false,
      isAdmin: false,
      isGift: !suspended && giftExpired,
      expired: !suspended && (paid || Boolean(user.accessExpiredAt) || giftExpired),
      expiresAt: giftExpired || giftActive
        ? accessExpiresAt
        : subscription?.currentPeriodEnd
          ? new Date(subscription.currentPeriodEnd)
          : accessExpiresAt,
      resources: defaultResourcesForPlan(NO_PLAN_CODE),
      canExport: false,
      source: user.planSource ?? 'default',
      subscriptionStatus: subscription?.status ?? null,
      currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
      maxSocialAccounts: 0,
    },
    0,
  )
}

/** Admin sempre entra; usuário comum precisa de plano pago ativo (ou Gift/cortesia). */
export function hasActivePlanAccess(access: PlanAccess): boolean {
  return access.isAdmin || (access.isPaid && access.plan !== NO_PLAN_CODE)
}

/** Período mensal vigente [início, fim) em UTC. */
export function currentUsagePeriod(now = new Date()): { periodKey: string; start: Date; end: Date } {
  const periodKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const { start, end } = monthRange(periodKey)
  return { periodKey, start, end }
}

/**
 * Reserva uma ação da cota mensal de forma atômica. Cria o documento do
 * período se ainda não existir e só incrementa quando `actionsUsed < quota`.
 * Retorna true quando a ação foi reservada.
 */
export async function consumeMonthlyAction(
  userId: string,
  quota: number,
  now = new Date(),
): Promise<boolean> {
  if (!Number.isFinite(quota) || quota <= 0) return false
  const { periodKey, start, end } = currentUsagePeriod(now)

  await tb_usagePeriods
    .updateOne(
      { userId, periodKey },
      {
        // `quota` é atualizada a cada consumo: se o plano mudar no meio do mês
        // (upgrade/downgrade), a cota vigente passa a valer imediatamente.
        $set: { quota, periodStart: start, periodEnd: end },
        $setOnInsert: { userId, periodKey, actionsUsed: 0 },
      },
      { upsert: true },
    )
    .catch((error: unknown) => {
      // Corrida no upsert: o índice único garante um único documento.
      if ((error as { code?: number }).code !== 11000) throw error
    })

  const updated = await tb_usagePeriods.findOneAndUpdate(
    {
      userId,
      periodKey,
      $expr: { $lt: ['$actionsUsed', '$quota'] },
    },
    { $inc: { actionsUsed: 1 } },
    { new: true },
  )

  return Boolean(updated)
}

/**
 * Estorna uma ação da cota quando a tentativa falhou sem enviar nada à Meta
 * (o retry vai consumir novamente). Nunca deixa o contador ficar negativo.
 */
export async function refundMonthlyAction(userId: string, now = new Date()): Promise<void> {
  const { periodKey } = currentUsagePeriod(now)
  await tb_usagePeriods.updateOne(
    { userId, periodKey, actionsUsed: { $gt: 0 } },
    { $inc: { actionsUsed: -1 } },
  )
}

export function canPlanResource(access: PlanAccess, resource: PlanResource): boolean {
  return access.resources[resource] === true
}

/**
 * Middleware server-side. O botão desabilitado no FRONT é só UX; esta é a
 * proteção real contra chamadas diretas à API.
 */
export function requirePlanResource(resource: PlanResource, options: { allowAdmin?: boolean } = {}) {
  // Por padrão admin passa em qualquer recurso (inclui exportação), como no
  // projeto GERENCIADOR FINANCEIRO. Pode ser restringido pontualmente.
  const allowAdmin = options.allowAdmin ?? true
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = authUserId(req)
      if (!userId) {
        sendError(res, 401, 'Sessão inválida.')
        return
      }
      if (allowAdmin && req.auth?.type === 'admin') {
        next()
        return
      }

      const access = await getPlanAccess(userId)
      if (!canPlanResource(access, resource)) {
        sendError(
          res,
          403,
          `${PLAN_RESOURCE_LABELS[resource]} não está incluído no seu plano. Faça upgrade para liberar.`,
          { code: 'PLAN_RESOURCE_REQUIRED', resource },
        )
        return
      }

      next()
    } catch (error) {
      next(error)
    }
  }
}

/**
 * Middleware para rotas que QUALQUER plano pago ativo pode usar, mas que não
 * devem ficar abertas para usuário sem plano / assinatura vencida (ex.:
 * dashboard). Admin passa sempre. Responde 403 PLAN_REQUIRED no paywall.
 */
export function requireActivePlan() {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = authUserId(req)
      if (!userId) {
        sendError(res, 401, 'Sessão inválida.')
        return
      }
      if (req.auth?.type === 'admin') {
        next()
        return
      }

      const access = await getPlanAccess(userId)
      if (!hasActivePlanAccess(access)) {
        sendError(res, 403, 'Escolha um plano para liberar este recurso.', {
          code: 'PLAN_REQUIRED',
        })
        return
      }

      next()
    } catch (error) {
      next(error)
    }
  }
}
