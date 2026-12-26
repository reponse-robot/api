import type { Request, Response } from 'express'
import tb_socialAccounts from '../../domains/schemas/tb_socialAccounts.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import tb_shortLinks from '../../domains/schemas/tb_shortLinks.ts'
import tb_linkClicks from '../../domains/schemas/tb_linkClicks.ts'
import tb_interactionLogs from '../../domains/schemas/tb_interactionLogs.ts'
import { authUserId, currentMonth, num, sendData, sendError } from '../../helpers/http.ts'
import { getPlanAccess } from '../plans/planAccessService.ts'

function startOfDayUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

function startOfWeekUtc(now: Date): Date {
  const day = now.getUTCDay()
  const diff = (day + 6) % 7
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diff))
}

function startOfMonthUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export default class DashboardController {
  static async summary(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const now = new Date()
    const dayStart = startOfDayUtc(now)
    const weekStart = startOfWeekUtc(now)
    const monthStart = startOfMonthUtc(now)

    const [
      access,
      accounts,
      activeAccounts,
      automations,
      activeAutomations,
      shortLinks,
      sentToday,
      sentWeek,
      sentMonth,
      skippedMonth,
      failedMonth,
      sentTotal,
      clicksWeek,
      clicksMonth,
      clicksTotalAgg,
    ] = await Promise.all([
      getPlanAccess(userId),
      tb_socialAccounts.countDocuments({ userId }),
      tb_socialAccounts.countDocuments({ userId, isActive: true }),
      tb_automationRules.countDocuments({ userId }),
      tb_automationRules.countDocuments({ userId, isActive: true }),
      tb_shortLinks.countDocuments({ userId }),
      tb_interactionLogs.countDocuments({ userId, status: 'SENT', createdAt: { $gte: dayStart } }),
      tb_interactionLogs.countDocuments({ userId, status: 'SENT', createdAt: { $gte: weekStart } }),
      tb_interactionLogs.countDocuments({ userId, status: 'SENT', createdAt: { $gte: monthStart } }),
      tb_interactionLogs.countDocuments({
        userId,
        status: { $in: ['SKIPPED_COOLDOWN', 'SKIPPED_QUOTA'] },
        createdAt: { $gte: monthStart },
      }),
      tb_interactionLogs.countDocuments({ userId, status: 'FAILED', createdAt: { $gte: monthStart } }),
      tb_interactionLogs.countDocuments({ userId, status: 'SENT' }),
      tb_linkClicks.countDocuments({ userId, clickedAt: { $gte: weekStart } }),
      tb_linkClicks.countDocuments({ userId, clickedAt: { $gte: monthStart } }),
      tb_shortLinks.aggregate<{ total: number }>([
        { $match: { userId } },
        { $group: { _id: null, total: { $sum: '$totalClicks' } } },
      ]),
    ])

    const quota = access.monthlyQuota
    const used = access.monthlyActionsUsed
    const percent = quota > 0 ? Math.min(100, Math.round((used / quota) * 1000) / 10) : 0

    return sendData(res, {
      plan: {
        plan: access.plan,
        billingPlan: access.billingPlan,
        planName: access.planName,
        isPaid: access.isPaid,
        isAdmin: access.isAdmin,
        isGift: access.isGift,
        expired: access.expired,
        expiresAt: access.expiresAt,
        source: access.source,
        subscriptionStatus: access.subscriptionStatus,
        currentPeriodEnd: access.currentPeriodEnd,
        maxSocialAccounts: access.maxSocialAccounts,
        resources: access.resources,
        canExport: access.canExport,
      },
      quota: {
        periodKey: currentMonth(),
        monthlyQuota: quota,
        used,
        remaining: access.monthlyActionsRemaining,
        percent,
      },
      counts: {
        socialAccounts: accounts,
        activeSocialAccounts: activeAccounts,
        automations,
        activeAutomations,
        shortLinks,
      },
      interactions: {
        today: sentToday,
        week: sentWeek,
        month: sentMonth,
        skippedMonth,
        failedMonth,
        total: sentTotal,
      },
      clicks: {
        week: clicksWeek,
        month: clicksMonth,
        total: clicksTotalAgg[0]?.total ?? 0,
      },
      generatedAt: now.toISOString(),
    })
  }

  static async analytics(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const requestedDays = num(req.query['days'])
    const days = Number.isFinite(requestedDays) ? Math.min(90, Math.max(7, Math.floor(requestedDays))) : 30

    const now = new Date()
    const todayStart = startOfDayUtc(now)
    const from = new Date(todayStart.getTime() - (days - 1) * 24 * 60 * 60 * 1000)
    const dateFormat = '%Y-%m-%d'
    const utc = 'UTC'

    const [interactionDaily, clickDaily, byAutomationRaw, byPlatformRaw, byLinkRaw, statusRaw, automationDocs, linkDocs] =
      await Promise.all([
        tb_interactionLogs.aggregate<{ _id: string; sent: number; skipped: number; failed: number }>([
          { $match: { userId, createdAt: { $gte: from } } },
          {
            $group: {
              _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: utc } },
              sent: { $sum: { $cond: [{ $eq: ['$status', 'SENT'] }, 1, 0] } },
              skipped: {
                $sum: {
                  $cond: [{ $in: ['$status', ['SKIPPED_COOLDOWN', 'SKIPPED_QUOTA']] }, 1, 0],
                },
              },
              failed: { $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] } },
            },
          },
        ]),
        tb_linkClicks.aggregate<{ _id: string; clicks: number }>([
          { $match: { userId, clickedAt: { $gte: from } } },
          {
            $group: {
              _id: { $dateToString: { format: dateFormat, date: '$clickedAt', timezone: utc } },
              clicks: { $sum: 1 },
            },
          },
        ]),
        tb_interactionLogs.aggregate<{ _id: string; sent: number; total: number }>([
          { $match: { userId, createdAt: { $gte: from } } },
          {
            $group: {
              _id: '$automationId',
              sent: { $sum: { $cond: [{ $eq: ['$status', 'SENT'] }, 1, 0] } },
              total: { $sum: 1 },
            },
          },
          { $sort: { sent: -1, total: -1 } },
          { $limit: 5 },
        ]),
        tb_interactionLogs.aggregate<{ _id: string; sent: number; total: number }>([
          { $match: { userId, createdAt: { $gte: from } } },
          {
            $group: {
              _id: '$platform',
              sent: { $sum: { $cond: [{ $eq: ['$status', 'SENT'] }, 1, 0] } },
              total: { $sum: 1 },
            },
          },
          { $sort: { total: -1 } },
        ]),
        tb_linkClicks.aggregate<{ _id: string; clicks: number }>([
          { $match: { userId, clickedAt: { $gte: from } } },
          { $group: { _id: '$linkId', clicks: { $sum: 1 } } },
          { $sort: { clicks: -1 } },
          { $limit: 5 },
        ]),
        tb_interactionLogs.aggregate<{ _id: string; count: number }>([
          { $match: { userId, createdAt: { $gte: from } } },
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ]),
        tb_automationRules.find({ userId }).select({ id: 1, name: 1 }).lean(),
        tb_shortLinks.find({ userId }).select({ id: 1, title: 1, slug: 1 }).lean(),
      ])

    const interactionsByDay = new Map(interactionDaily.map((row) => [row._id, row]))
    const clicksByDay = new Map(clickDaily.map((row) => [row._id, row.clicks]))
    const daily: Array<{ date: string; sent: number; skipped: number; failed: number; clicks: number }> = []
    for (let index = 0; index < days; index += 1) {
      const date = isoDay(new Date(from.getTime() + index * 24 * 60 * 60 * 1000))
      const interaction = interactionsByDay.get(date)
      daily.push({
        date,
        sent: interaction?.sent ?? 0,
        skipped: interaction?.skipped ?? 0,
        failed: interaction?.failed ?? 0,
        clicks: clicksByDay.get(date) ?? 0,
      })
    }

    const automationNames = new Map(automationDocs.map((doc) => [doc.id, doc.name]))
    const linkById = new Map(linkDocs.map((doc) => [doc.id, doc]))
    const statusTotals: Record<string, number> = { SENT: 0, SKIPPED_COOLDOWN: 0, SKIPPED_QUOTA: 0, FAILED: 0 }
    for (const row of statusRaw) statusTotals[row._id] = row.count

    return sendData(res, {
      period: { days, from: isoDay(from), to: isoDay(todayStart) },
      daily,
      byAutomation: byAutomationRaw.map((row) => ({
        automationId: row._id,
        name: automationNames.get(row._id) ?? 'Automação removida',
        sent: row.sent,
        total: row.total,
      })),
      byPlatform: byPlatformRaw.map((row) => ({ platform: row._id, sent: row.sent, total: row.total })),
      byLink: byLinkRaw.map((row) => {
        const link = linkById.get(row._id)
        return {
          linkId: row._id,
          title: link?.title ?? '',
          slug: link?.slug ?? '',
          clicks: row.clicks,
        }
      }),
      statusTotals,
    })
  }
}
