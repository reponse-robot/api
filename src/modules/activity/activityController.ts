import type { Request, Response } from 'express'
import tb_interactionLogs from '../../domains/schemas/tb_interactionLogs.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import tb_socialAccounts from '../../domains/schemas/tb_socialAccounts.ts'
import { authUserId, num, sendData, sendError, str } from '../../helpers/http.ts'

const STATUSES = ['SENT', 'SKIPPED_COOLDOWN', 'SKIPPED_QUOTA', 'FAILED'] as const

export default class ActivityController {
  static async list(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const requestedLimit = num(req.query['limit'])
    const limit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, Math.floor(requestedLimit))) : 50
    const requestedOffset = num(req.query['offset'])
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0

    const filter: Record<string, unknown> = { userId }
    const status = str(req.query['status']).toUpperCase()
    if ((STATUSES as readonly string[]).includes(status)) filter['status'] = status
    const automationId = str(req.query['automationId'])
    if (automationId) filter['automationId'] = automationId
    const socialAccountId = str(req.query['socialAccountId'])
    if (socialAccountId) filter['socialAccountId'] = socialAccountId
    const platform = str(req.query['platform']).toUpperCase()
    if (['INSTAGRAM', 'FACEBOOK', 'TIKTOK'].includes(platform)) filter['platform'] = platform

    const [logs, total, automations, accounts] = await Promise.all([
      tb_interactionLogs.find(filter).sort({ createdAt: -1 }).skip(offset).limit(limit).lean(),
      tb_interactionLogs.countDocuments(filter),
      tb_automationRules.find({ userId }).select({ id: 1, name: 1 }).lean(),
      tb_socialAccounts.find({ userId }).select({ id: 1, username: 1, platform: 1 }).lean(),
    ])

    const automationNames = new Map(automations.map((automation) => [automation.id, automation.name]))
    const accountLabels = new Map(
      accounts.map((account) => [account.id, `${account.platform === 'INSTAGRAM' ? 'Instagram' : account.platform === 'FACEBOOK' ? 'Facebook' : 'TikTok'} @${account.username}`]),
    )

    return sendData(res, {
      items: logs.map((log) => ({
        ...log,
        automationName: automationNames.get(log.automationId) ?? 'Automação removida',
        accountLabel: accountLabels.get(log.socialAccountId) ?? null,
      })),
      total,
      limit,
      offset,
    })
  }
}
