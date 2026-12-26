import tb_subscriptions from '../../domains/schemas/tb_subscriptions.ts'
import tb_users from '../../domains/schemas/tb_users.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import { env } from '../../config/env.ts'
import { isPaidPlan, normalizePlanCode, planLabel } from '../../constants/planAccess.ts'
import { sendPlanExpiryEmail } from '../../helpers/email.ts'
import { SUBSCRIPTION_GRACE_MS, subscriptionGrantsAccess } from './planAccessService.ts'

export interface ExpirationResult {
  checked: number
  downgraded: number
  skippedAdmin: number
  skippedManual: number
  /** Gifts (cortesias) que perderam o acesso por vencimento. */
  giftsExpired: number
  /** Automações desligadas por vencimento/bloqueio de plano. */
  automationsDeactivated: number
  /** Avisos de vencimento entregues por e-mail. */
  notified: number
}

interface AccessUserRecord {
  id: string
  name: string
  email: string
  type?: string | null
  plan?: string | null
  manualAccess?: boolean | null
  accessExpiresAt?: Date | null
  accessExpiredAt?: Date | null
  planExpiryNotifiedFor?: Date | null
  planUpdatedAt?: Date | null
}

/** Data civil (YYYY-MM-DD) no fuso de São Paulo — usada para o aviso no dia do vencimento. */
export function accessDateKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

/** Desliga todas as automações do usuário (necessário reativar à mão após renovar). */
export async function deactivateUserAutomations(userId: string): Promise<number> {
  const result = await tb_automationRules.updateMany(
    { userId, isActive: true },
    { $set: { isActive: false } },
  )
  return result.modifiedCount
}

/**
 * Envia o aviso de vencimento no dia (ou depois, em catch-up). O marcador
 * `planExpiryNotifiedFor` é reivindicado atomicamente ANTES do envio para que
 * execuções concorrentes (boot, cron diário, botão admin/cron externo) não
 * dupliquem o e-mail; em falha, a reivindicação é devolvida para retry.
 */
async function notifyExpiryIfDue(input: {
  user: AccessUserRecord
  planName: string
  dueAt: Date
  isGift: boolean
  now: Date
}): Promise<boolean> {
  const { user, dueAt, now } = input
  if (accessDateKey(dueAt) > accessDateKey(now)) return false
  const alreadyNotified = user.planExpiryNotifiedFor
    ? new Date(user.planExpiryNotifiedFor).getTime()
    : null
  if (alreadyNotified === dueAt.getTime()) return false

  const previousMarker = user.planExpiryNotifiedFor
    ? new Date(user.planExpiryNotifiedFor)
    : null
  const claimFilter: Record<string, unknown> = {
    id: user.id,
    planExpiryNotifiedFor: { $ne: dueAt },
    // Se o admin/pagamento mudou o plano entre a leitura e a reivindicação,
    // esta execução não envia aviso de um vencimento que já não existe.
    planUpdatedAt: user.planUpdatedAt ?? null,
  }
  if (input.isGift) {
    // Não avisa de um vencimento de Gift que já foi estendido/removido.
    claimFilter['manualAccess'] = true
    claimFilter['accessExpiresAt'] = dueAt
  } else {
    // Não avisa de assinatura depois que o usuário virou Gift ativo.
    claimFilter['manualAccess'] = { $ne: true }
  }
  const claimed = await tb_users
    .findOneAndUpdate(claimFilter, { $set: { planExpiryNotifiedFor: dueAt } }, { new: true })
    .lean()
  if (!claimed) return false

  const releaseClaim = async () => {
    await tb_users.updateOne(
      { id: user.id, planExpiryNotifiedFor: dueAt },
      { $set: { planExpiryNotifiedFor: previousMarker } },
    )
  }

  try {
    const { delivered } = await sendPlanExpiryEmail(user.email, user.name, {
      planName: input.planName,
      expiresAt: dueAt,
      expired: dueAt.getTime() <= now.getTime(),
      isGift: input.isGift,
      renewUrl: `${env.APP_URL.replace(/\/$/, '')}/planos`,
    })
    if (!delivered) {
      await releaseClaim()
      return false
    }
    return true
  } catch (error) {
    await releaseClaim()
    console.error(
      `[vencimento] falha ao enviar aviso para ${user.email}:`,
      error instanceof Error ? error.message : String(error),
    )
    return false
  }
}

/**
 * Rotina diária de validade e avisos:
 * - avisa por e-mail no dia do vencimento (Gift ou assinatura) com idempotência;
 * - Gift vencido → perde acesso (`manualAccess=false` + `accessExpiredAt`) e
 *   todas as automações são desligadas;
 * - assinatura paga vencida (além da tolerância) e sem Gift ativo → volta para
 *   "sem plano" (paywall), desliga automações e mantém o histórico da sessão;
 * - admin nunca é rebaixado. Pagar de novo reativa o plano, mas as automações
 *   continuam desligadas até o usuário religar manualmente.
 */
export async function expireOverdueSubscriptions(now = new Date()): Promise<ExpirationResult> {
  const result: ExpirationResult = {
    checked: 0,
    downgraded: 0,
    skippedAdmin: 0,
    skippedManual: 0,
    giftsExpired: 0,
    automationsDeactivated: 0,
    notified: 0,
  }

  // 1) Avisos de vencimento (antes de expirar, para o Gift ainda estar ativo).
  const giftCandidates = (await tb_users
    .find({
      type: { $ne: 'admin' },
      manualAccess: true,
      plan: { $ne: 'free' },
      accessExpiresAt: { $ne: null },
    })
    .lean()) as unknown as AccessUserRecord[]

  for (const user of giftCandidates) {
    if (!user.accessExpiresAt) continue
    const dueAt = new Date(user.accessExpiresAt)
    if (accessDateKey(dueAt) > accessDateKey(now)) continue
    if (
      await notifyExpiryIfDue({
        user,
        planName: planLabel(user.plan),
        dueAt,
        isGift: true,
        now,
      })
    ) {
      result.notified += 1
    }
  }

  const subscriptionDocs = await tb_subscriptions
    .find({
      status: { $in: ['active', 'trialing', 'past_due', 'canceled'] },
      currentPeriodEnd: { $ne: null },
    })
    .sort({ createdAt: 1 })
    .lean()

  const latestByUser = new Map<string, (typeof subscriptionDocs)[number]>()
  for (const subscription of subscriptionDocs) latestByUser.set(subscription.userId, subscription)

  for (const subscription of latestByUser.values()) {
    if (subscription.status === 'canceled' && !subscription.cancelAtPeriodEnd) continue
    if (!subscription.currentPeriodEnd) continue
    const dueAt = new Date(subscription.currentPeriodEnd)
    if (accessDateKey(dueAt) > accessDateKey(now)) continue

    const user = (await tb_users.findOne({ id: subscription.userId }).lean()) as unknown as
      | AccessUserRecord
      | null
    if (!user) continue
    if (user.type === 'admin') continue
    // Gift ativo (ou vencendo) tem o próprio aviso e não é assinatura paga.
    if (user.manualAccess === true) continue
    if (!isPaidPlan(user.plan) && !user.accessExpiredAt) continue

    if (
      await notifyExpiryIfDue({
        user,
        planName: planLabel(subscription.planType || user.plan),
        dueAt,
        isGift: false,
        now,
      })
    ) {
      result.notified += 1
    }
  }

  // 2) Gift vencido: bloqueia acesso; automações são desligadas.
  const expiredGifts = (await tb_users
    .find({
      type: { $ne: 'admin' },
      manualAccess: true,
      plan: { $ne: 'free' },
      accessExpiresAt: { $ne: null, $lte: now },
    })
    .lean()) as unknown as AccessUserRecord[]

  for (const user of expiredGifts) {
    const giftFilter = {
      id: user.id,
      manualAccess: true,
      accessExpiresAt: { $ne: null, $lte: now },
    }
    // Um assinante pagante que também recebeu Gift não pode perder o acesso
    // (nem ter as automações desligadas) quando só o Gift vence: o Gift é
    // encerrado e o plano volta a ser o da assinatura que continua válida.
    const subscription = await tb_subscriptions
      .findOne({ userId: user.id })
      .sort({ createdAt: -1 })
      .lean()
    if (subscriptionGrantsAccess(subscription, now)) {
      const subPlan = normalizePlanCode(String(subscription?.planType ?? ''))
      const patch: Record<string, unknown> = {
        manualAccess: false,
        accessExpiresAt: null,
        accessExpiredAt: null,
        planExpiryNotifiedFor: null,
        planUpdatedAt: now,
      }
      if (isPaidPlan(subPlan)) {
        patch['plan'] = subPlan
        patch['planSource'] = 'webhook'
      }
      const updated = await tb_users.updateOne(giftFilter, { $set: patch })
      if (updated.modifiedCount === 0) continue
      result.giftsExpired += 1
      continue
    }

    const updated = await tb_users.updateOne(giftFilter, {
      $set: {
        manualAccess: false,
        accessExpiredAt: now,
        planUpdatedAt: now,
      },
    })
    if (updated.modifiedCount === 0) continue
    result.giftsExpired += 1
    result.automationsDeactivated += await deactivateUserAutomations(user.id)
  }

  // 3) Assinaturas pagas vencidas: 24h de tolerância para active/trialing/
  // past_due (mesma regra de subscriptionGrantsAccess); canceled vence no fim
  // do período, sem tolerância.
  const graceCutoff = new Date(now.getTime() - SUBSCRIPTION_GRACE_MS)
  const expired = await tb_subscriptions
    .find({
      currentPeriodEnd: { $ne: null },
      $or: [
        {
          status: { $in: ['active', 'trialing', 'past_due'] },
          currentPeriodEnd: { $lte: graceCutoff },
        },
        { status: 'canceled', currentPeriodEnd: { $lte: now } },
      ],
    })
    .lean()

  const userIds = [...new Set(expired.map((subscription) => subscription.userId))]
  result.checked = expired.length

  for (const userId of userIds) {
    const user = (await tb_users.findOne({ id: userId }).lean()) as unknown as
      | AccessUserRecord
      | null
    if (!user) continue

    if (user.type === 'admin') {
      result.skippedAdmin += 1
      continue
    }
    if (user.manualAccess === true) {
      result.skippedManual += 1
      continue
    }
    // Gift já venceu neste ciclo: preserva o plano espelhado como histórico.
    if (user.accessExpiredAt) continue
    if (normalizePlanCode(user.plan) === 'free') continue

    // Se ainda existe outra assinatura válida (ex.: renovação), não rebaixa.
    // (free aqui é o sentinela interno de "sem plano".)
    const subscriptions = await tb_subscriptions.find({ userId }).lean()
    if (subscriptions.some((subscription) => subscriptionGrantsAccess(subscription, now))) {
      continue
    }

    // Update condicional ao snapshot: se um pagamento (webhook Cakto) ou o
    // admin renovar/trocar o plano entre a leitura e a gravação, não rebaixa.
    const updated = await tb_users.updateOne(
      {
        id: userId,
        type: { $ne: 'admin' },
        plan: user.plan ?? '',
        planUpdatedAt: user.planUpdatedAt ?? null,
        manualAccess: { $ne: true },
        accessExpiredAt: null,
      },
      {
        $set: {
          plan: 'free',
          manualAccess: false,
          accessExpiresAt: null,
          accessExpiredAt: now,
          planSource: 'webhook',
          planUpdatedAt: now,
        },
      },
    )
    if (updated.modifiedCount === 0) continue

    await tb_subscriptions.updateMany(
      { userId, currentPeriodEnd: { $ne: null, $lte: now } },
      { $set: { status: 'unpaid', cancelAtPeriodEnd: false } },
    )
    result.automationsDeactivated += await deactivateUserAutomations(userId)
    result.downgraded += 1
  }

  return result
}
