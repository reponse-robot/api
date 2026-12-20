import tb_subscriptions from '../../domains/schemas/tb_subscriptions.ts'
import tb_users from '../../domains/schemas/tb_users.ts'
import { normalizePlanCode } from '../../constants/planAccess.ts'
import { subscriptionGrantsAccess } from './planAccessService.ts'

export interface ExpirationResult {
  checked: number
  downgraded: number
  skippedAdmin: number
  skippedManual: number
}

/**
 * Verificação diária de validade:
 * - assinatura paga vencida (além da tolerância) e sem liberação manual →
 *   o usuário volta para o plano FREE;
 * - admin nunca é rebaixado;
 * - quem tem liberação manual (manualAccess) também é preservado.
 *
 * O usuário continua acessando a plataforma (recursos do Free); perde apenas
 * os recursos extras do plano pago.
 */
export async function expireOverdueSubscriptions(now = new Date()): Promise<ExpirationResult> {
  const expired = await tb_subscriptions
    .find({
      status: { $in: ['active', 'trialing', 'past_due', 'canceled'] },
      currentPeriodEnd: { $ne: null, $lt: now },
    })
    .lean()

  const userIds = [...new Set(expired.map((subscription) => subscription.userId))]
  const result: ExpirationResult = {
    checked: expired.length,
    downgraded: 0,
    skippedAdmin: 0,
    skippedManual: 0,
  }

  for (const userId of userIds) {
    const user = await tb_users.findOne({ id: userId }).lean()
    if (!user) continue

    if (user.type === 'admin') {
      result.skippedAdmin += 1
      continue
    }
    if (user.manualAccess === true) {
      result.skippedManual += 1
      continue
    }
    if (normalizePlanCode(user.plan) === 'free') continue

    // Se ainda existe outra assinatura válida (ex.: renovação), não rebaixa.
    const subscriptions = await tb_subscriptions.find({ userId }).lean()
    if (subscriptions.some((subscription) => subscriptionGrantsAccess(subscription, now))) {
      continue
    }

    await tb_users.updateOne(
      { id: userId },
      {
        $set: {
          plan: 'free',
          planSource: 'webhook',
          planUpdatedAt: now,
        },
      },
    )
    await tb_subscriptions.updateMany(
      { userId, currentPeriodEnd: { $ne: null, $lt: now } },
      { $set: { status: 'unpaid', cancelAtPeriodEnd: false } },
    )
    result.downgraded += 1
  }

  return result
}
