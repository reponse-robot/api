import type { NextFunction, Request, Response } from 'express'
import tb_users from '../../domains/schemas/tb_users.ts'
import tb_plans from '../../domains/schemas/tb_plans.ts'
import tb_subscriptions, { type ISubscription } from '../../domains/schemas/tb_subscriptions.ts'
import tb_usagePeriods from '../../domains/schemas/tb_usagePeriods.ts'
import { authUserId, currentMonth, monthRange, sendError } from '../../helpers/http.ts'
import {
  PLAN_RESOURCE_LABELS,
  defaultMaxAccountsForPlan,
  defaultQuotaForPlan,
  defaultResourcesForPlan,
  fillPlanResources,
  isPaidPlan,
  normalizePlanCode,
  type PlanResource,
  type PlanResources,
} from '../../constants/planAccess.ts'

const GRACE_MS = 24 * 60 * 60 * 1000

export interface PlanAccess {
  /** Plano efetivo para acesso (vira `free` quando a assinatura paga venceu). */
  plan: string
  /** Plano salvo no usuário (pode ser pago mesmo com acesso efetivo free). */
  billingPlan: string
  planName: string | null
  isPaid: boolean
  isAdmin: boolean
  /** Assinatura paga vencida/ausente: perdeu os extras, manteve a plataforma. */
  expired: boolean
  resources: PlanResources
  canExport: boolean
  source: 'default' | 'admin' | 'webhook' | 'unknown'
  subscriptionStatus: string | null
  currentPeriodEnd: Date | null
  /** Cota mensal de DMs/ações do plano efetivo. */
  monthlyQuota: number
  /** Ações/DMs já consumidas no mês corrente. */
  monthlyActionsUsed: number
  monthlyActionsRemaining: number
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
  return periodEnd.getTime() + GRACE_MS > now.getTime()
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
 * Regras:
 * - Admin nunca paga e tem todos os recursos liberados (exceto exportData, que
 *   continua vindo do plano para respeitar a regra de produto).
 * - Assinatura paga válida (ou liberação manual) → recursos do plano.
 * - Assinatura vencida/ausente → volta para os recursos do FREE: o usuário
 *   continua usando a plataforma, mas perde os extras do plano.
 */
export async function getPlanAccess(userId: string): Promise<PlanAccess> {
  const period = currentMonth()
  const user = await tb_users.findOne({ id: userId }).lean()
  if (!user) {
    return {
      plan: 'free',
      billingPlan: 'free',
      planName: null,
      isPaid: false,
      isAdmin: false,
      expired: false,
      resources: fillPlanResources(null, defaultResourcesForPlan('free')),
      canExport: false,
      source: 'unknown',
      subscriptionStatus: null,
      currentPeriodEnd: null,
      monthlyQuota: defaultQuotaForPlan('free'),
      monthlyActionsUsed: 0,
      monthlyActionsRemaining: defaultQuotaForPlan('free'),
      maxSocialAccounts: defaultMaxAccountsForPlan('free'),
    }
  }

  const isAdmin = user.type === 'admin'
  const billingPlan = normalizePlanCode(user.plan)

  const [planDoc, freePlanDoc, subscription, usage] = await Promise.all([
    tb_plans.findOne({ code: billingPlan }).lean(),
    tb_plans.findOne({ code: 'free' }).lean(),
    tb_subscriptions.findOne({ userId }).sort({ createdAt: -1 }).lean(),
    tb_usagePeriods.findOne({ userId, periodKey: period }).lean(),
  ])

  const freeResources = fillPlanResources(freePlanDoc?.resources, defaultResourcesForPlan('free'))
  const planResources = fillPlanResources(planDoc?.resources, defaultResourcesForPlan(billingPlan))

  const freeQuota = freePlanDoc?.monthlyQuota ?? defaultQuotaForPlan('free')
  const freeMaxAccounts = freePlanDoc?.maxSocialAccounts ?? defaultMaxAccountsForPlan('free')

  const withUsage = (base: Omit<PlanAccess, 'monthlyActionsUsed' | 'monthlyActionsRemaining' | 'monthlyQuota'>, quota: number): PlanAccess => {
    const used = Math.max(0, usage?.actionsUsed ?? 0)
    return {
      ...base,
      monthlyQuota: quota,
      monthlyActionsUsed: used,
      monthlyActionsRemaining: Math.max(0, quota - used),
    }
  }

  if (isAdmin) {
    const resources = allowAll(planResources)
    // Exportação não tem bypass: depende do recurso no plano do admin.
    resources.exportData = planResources.exportData === true
    return withUsage(
      {
        plan: billingPlan,
        billingPlan,
        planName: planDoc?.name ?? null,
        isPaid: true,
        isAdmin: true,
        expired: false,
        resources,
        canExport: resources.exportData === true,
        source: 'admin',
        subscriptionStatus: subscription?.status ?? null,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        maxSocialAccounts: planDoc?.maxSocialAccounts ?? defaultMaxAccountsForPlan(billingPlan),
      },
      planDoc?.monthlyQuota ?? defaultQuotaForPlan(billingPlan),
    )
  }

  const paid = isPaidPlan(billingPlan)
  const manual = user.manualAccess === true
  const validSubscription = subscriptionGrantsAccess(subscription)

  if (!paid || manual || validSubscription) {
    return withUsage(
      {
        plan: billingPlan,
        billingPlan,
        planName: planDoc?.name ?? null,
        isPaid: paid,
        isAdmin: false,
        expired: false,
        resources: planResources,
        canExport: planResources.exportData === true,
        source: user.planSource ?? 'default',
        subscriptionStatus: subscription?.status ?? null,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        maxSocialAccounts: planDoc?.maxSocialAccounts ?? defaultMaxAccountsForPlan(billingPlan),
      },
      planDoc?.monthlyQuota ?? defaultQuotaForPlan(billingPlan),
    )
  }

  // Plano pago sem pagamento válido: mantém a plataforma (free), perde extras.
  return withUsage(
    {
      plan: 'free',
      billingPlan,
      planName: freePlanDoc?.name ?? 'Free',
      isPaid: false,
      isAdmin: false,
      expired: true,
      resources: freeResources,
      canExport: freeResources.exportData === true,
      source: user.planSource ?? 'default',
      subscriptionStatus: subscription?.status ?? null,
      currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
      maxSocialAccounts: freeMaxAccounts,
    },
    freeQuota,
  )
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
  const allowAdmin = options.allowAdmin ?? resource !== 'exportData'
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
