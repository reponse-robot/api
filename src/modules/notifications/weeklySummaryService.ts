import tb_users from '../../domains/schemas/tb_users.ts'
import tb_interactionLogs from '../../domains/schemas/tb_interactionLogs.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import tb_linkClicks from '../../domains/schemas/tb_linkClicks.ts'
import tb_usagePeriods from '../../domains/schemas/tb_usagePeriods.ts'
import { env } from '../../config/env.ts'
import { sendWeeklySummaryEmail } from '../../helpers/email.ts'
import { currentMonth } from '../../helpers/http.ts'
import { getPlanAccess } from '../plans/planAccessService.ts'

function startOfWeekUtc(now: Date): Date {
  const day = now.getUTCDay()
  const diff = (day + 6) % 7
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diff))
}

/** Segunda-feira da semana em UTC, formato YYYY-MM-DD. */
export function weekKey(date: Date): string {
  return startOfWeekUtc(date).toISOString().slice(0, 10)
}

export interface WeeklySummary {
  weekInteractions: number
  weekClicks: number
  quotaUsed: number
  quotaTotal: number
  quotaPercent: number
  topAutomation: { name: string; count: number } | null
}

export async function computeWeeklySummary(userId: string, now = new Date()): Promise<WeeklySummary> {
  const weekStart = startOfWeekUtc(now)
  const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000)
  const periodKey = currentMonth()

  const [interactions, clicks, usage, access, automations] = await Promise.all([
    tb_interactionLogs
      .find({ userId, status: 'SENT', createdAt: { $gte: weekStart, $lt: weekEnd } })
      .select({ automationId: 1 })
      .lean(),
    tb_linkClicks.countDocuments({ userId, clickedAt: { $gte: weekStart, $lt: weekEnd } }),
    tb_usagePeriods.findOne({ userId, periodKey }).lean(),
    getPlanAccess(userId),
    tb_automationRules.find({ userId }).select({ id: 1, name: 1 }).lean(),
  ])

  const countByAutomation = new Map<string, number>()
  for (const log of interactions) {
    countByAutomation.set(log.automationId, (countByAutomation.get(log.automationId) ?? 0) + 1)
  }
  const nameById = new Map(automations.map((automation) => [automation.id, automation.name]))
  let topAutomation: WeeklySummary['topAutomation'] = null
  for (const [automationId, count] of countByAutomation) {
    if (!topAutomation || count > topAutomation.count) {
      topAutomation = { name: nameById.get(automationId) ?? 'Automação removida', count }
    }
  }

  const quotaTotal = access.monthlyQuota
  const quotaUsed = Math.min(quotaTotal, usage?.actionsUsed ?? access.monthlyActionsUsed)
  const quotaPercent = quotaTotal > 0 ? (quotaUsed / quotaTotal) * 100 : 0

  return {
    weekInteractions: interactions.length,
    weekClicks: clicks,
    quotaUsed,
    quotaTotal,
    quotaPercent,
    topAutomation,
  }
}

export async function sendWeeklySummaryToUser(
  userId: string,
  now = new Date(),
  options: { force?: boolean } = {},
): Promise<{ delivered: boolean; skipped: boolean; summary: WeeklySummary }> {
  const user = await tb_users.findOne({ id: userId }).lean()
  if (!user) throw new Error('Usuário não encontrado.')

  const currentWeek = weekKey(now)
  const summary = await computeWeeklySummary(userId, now)
  // Cron idempotente: quem já recebeu nesta semana não recebe de novo num retry.
  if (!options.force && user.lastWeeklySummaryWeek === currentWeek) {
    return { delivered: false, skipped: true, summary }
  }

  const { delivered } = await sendWeeklySummaryEmail(user.email, user.name, {
    ...summary,
    appUrl: env.APP_URL,
  })

  if (delivered) {
    await tb_users.updateOne({ id: userId }, { $set: { lastWeeklySummaryWeek: currentWeek } })
  }

  return { delivered, skipped: false, summary }
}

/** Disparo por cron externo: envia o resumo para quem ativou o lembrete. */
export async function runWeeklyDigest(
  now = new Date(),
): Promise<{ users: number; sent: number; skipped: number; delivered: number; failed: number }> {
  const users = await tb_users
    .find({ weeklyEmailEnabled: true, status: 'active', emailVerified: { $ne: false } })
    .limit(2000)
    .lean()

  let sent = 0
  let skipped = 0
  let delivered = 0
  let failed = 0
  const chunkSize = 20
  for (let start = 0; start < users.length; start += chunkSize) {
    const chunk = users.slice(start, start + chunkSize)
    await Promise.all(
      chunk.map(async (user) => {
        try {
          const result = await sendWeeklySummaryToUser(user.id, now)
          if (result.skipped) skipped += 1
          else sent += 1
          if (result.delivered) delivered += 1
        } catch (error) {
          failed += 1
          console.error(`[resumo semanal] falha para ${user.email}:`, error)
        }
      }),
    )
  }
  return { users: users.length, sent, skipped, delivered, failed }
}
