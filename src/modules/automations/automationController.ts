import type { Request, Response } from 'express'
import tb_automationRules, {
  type ActionChannel,
  type IAutomationRule,
  type TriggerType,
} from '../../domains/schemas/tb_automationRules.ts'
import tb_socialAccounts from '../../domains/schemas/tb_socialAccounts.ts'
import tb_shortLinks from '../../domains/schemas/tb_shortLinks.ts'
import { authUserId, bool, num, optStr, sendData, sendError, str } from '../../helpers/http.ts'
import { isValidSpintax } from '../../helpers/spintax.ts'

// `NEW_FOLLOWER` fica no enum do schema (roadmap), mas não é aceito enquanto a
// fila de webhooks não processar eventos de seguidor.
const TRIGGER_TYPES: TriggerType[] = ['COMMENT_KEYWORD', 'COMMENT_ANY']
const ACTION_CHANNELS: ActionChannel[] = ['PUBLIC_REPLY', 'DIRECT_MESSAGE', 'BOTH']

interface ParsedTemplates {
  values: string[]
  error: string | null
}

function parseTemplates(value: unknown, label: string): ParsedTemplates {
  if (value === undefined || value === null) return { values: [], error: null }
  if (!Array.isArray(value)) return { values: [], error: `Campo ${label} deve ser uma lista.` }
  const values: string[] = []
  for (const item of value) {
    const text = str(item)
    if (!text) continue
    if (text.length > 1000) return { values: [], error: `Cada mensagem de ${label} pode ter até 1000 caracteres.` }
    if (!isValidSpintax(text)) {
      return { values: [], error: `Há chaves desbalanceadas em ${label}. Exemplo válido: {Oi|Olá}!` }
    }
    values.push(text)
    if (values.length > 10) return { values: [], error: `Máximo de 10 mensagens em ${label}.` }
  }
  return { values, error: null }
}

interface ParsedKeywords {
  values: string[]
  error: string | null
}

function parseKeywords(value: unknown): ParsedKeywords {
  if (value === undefined || value === null) return { values: [], error: null }
  if (!Array.isArray(value)) return { values: [], error: 'Campo keywords deve ser uma lista.' }
  const seen = new Set<string>()
  for (const item of value) {
    const keyword = str(item).toLowerCase()
    if (!keyword) continue
    if (keyword.length > 80) return { values: [], error: 'Cada palavra-chave pode ter até 80 caracteres.' }
    seen.add(keyword)
    if (seen.size > 30) return { values: [], error: 'Máximo de 30 palavras-chave por automação.' }
  }
  return { values: [...seen], error: null }
}

function parseCooldown(value: unknown): number | null {
  if (value === undefined) return 60
  const parsed = num(value)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 43_200) return null
  return Math.floor(parsed)
}

function parseChannel(value: unknown): ActionChannel | null {
  const raw = str(value).toUpperCase() as ActionChannel
  return ACTION_CHANNELS.includes(raw) ? raw : null
}

function parseTrigger(value: unknown): TriggerType | null {
  const raw = str(value).toUpperCase() as TriggerType
  return TRIGGER_TYPES.includes(raw) ? raw : null
}

async function validateAccount(userId: string, accountId: string): Promise<{ id: string; platform: string } | null> {
  if (!accountId) return null
  const account = await tb_socialAccounts.findOne({ id: accountId, userId }).lean()
  if (!account) return null
  return { id: account.id, platform: account.platform }
}

async function validateShortLink(userId: string, linkId: string): Promise<boolean> {
  if (!linkId) return true
  const link = await tb_shortLinks.findOne({ id: linkId, userId }).lean()
  return Boolean(link)
}

export default class AutomationController {
  static async list(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const rules = await tb_automationRules.find({ userId }).sort({ createdAt: -1 }).lean()
    return sendData(res, rules)
  }

  static async create(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const name = str(req.body['name'])
    if (name.length < 2) return sendError(res, 400, 'Informe um nome para a automação.')
    if (name.length > 80) return sendError(res, 400, 'O nome da automação pode ter até 80 caracteres.')

    const socialAccountId = str(req.body['socialAccountId'])
    const account = await validateAccount(userId, socialAccountId)
    if (!account) return sendError(res, 400, 'Selecione uma conta social conectada.')
    if (account.platform === 'TIKTOK') {
      return sendError(res, 400, 'O TikTok ainda não suporta automações de comentário.', { code: 'TIKTOK_BETA' })
    }

    const triggerType = parseTrigger(req.body['triggerType'] ?? 'COMMENT_KEYWORD')
    if (!triggerType) return sendError(res, 400, 'Tipo de gatilho inválido.')
    const actionChannel = parseChannel(req.body['actionChannel'] ?? 'BOTH')
    if (!actionChannel) return sendError(res, 400, 'Canal de ação inválido.')

    const keywords = parseKeywords(req.body['keywords'])
    if (keywords.error) return sendError(res, 400, keywords.error)
    if (triggerType === 'COMMENT_KEYWORD' && keywords.values.length === 0) {
      return sendError(res, 400, 'Informe pelo menos uma palavra-chave para o gatilho por palavra-chave.')
    }

    const publicTemplates = parseTemplates(req.body['publicTemplates'], 'resposta pública')
    if (publicTemplates.error) return sendError(res, 400, publicTemplates.error)
    const dmTemplates = parseTemplates(req.body['dmTemplates'], 'mensagem direta')
    if (dmTemplates.error) return sendError(res, 400, dmTemplates.error)

    if ((actionChannel === 'PUBLIC_REPLY' || actionChannel === 'BOTH') && publicTemplates.values.length === 0) {
      return sendError(res, 400, 'Adicione pelo menos uma resposta pública.')
    }
    if ((actionChannel === 'DIRECT_MESSAGE' || actionChannel === 'BOTH') && dmTemplates.values.length === 0) {
      return sendError(res, 400, 'Adicione pelo menos uma mensagem direta.')
    }

    const shortLinkId = optStr(req.body['shortLinkId'])
    if (shortLinkId && !(await validateShortLink(userId, shortLinkId))) {
      return sendError(res, 400, 'Link curto não encontrado.')
    }

    const cooldownMinutes = parseCooldown(req.body['cooldownMinutes'])
    if (cooldownMinutes === null) {
      return sendError(res, 400, 'Cooldown inválido. Use entre 0 e 43200 minutos.')
    }

    const created = await tb_automationRules.create({
      userId,
      socialAccountId,
      name,
      postExternalId: optStr(req.body['postExternalId']),
      triggerType,
      keywords: keywords.values,
      actionChannel,
      publicTemplates: publicTemplates.values,
      dmTemplates: dmTemplates.values,
      shortLinkId,
      cooldownMinutes,
      isActive: bool(req.body['isActive'], true),
    })

    return sendData(res, created.toObject(), 201)
  }

  static async update(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const automationId = str(req.params['automationId'])

    const found = await tb_automationRules.findOne({ id: automationId, userId }).lean()
    if (!found) return sendError(res, 404, 'Automação não encontrada.')

    const patch: Record<string, unknown> = {}
    let nextTrigger: TriggerType = found.triggerType
    let nextChannel: ActionChannel = found.actionChannel
    let nextKeywords = found.keywords
    let nextPublic = found.publicTemplates
    let nextDm = found.dmTemplates

    if ('name' in req.body) {
      const name = str(req.body['name'])
      if (name.length < 2) return sendError(res, 400, 'Informe um nome para a automação.')
      if (name.length > 80) return sendError(res, 400, 'O nome da automação pode ter até 80 caracteres.')
      patch['name'] = name
    }

    if ('socialAccountId' in req.body) {
      const account = await validateAccount(userId, str(req.body['socialAccountId']))
      if (!account) return sendError(res, 400, 'Selecione uma conta social conectada.')
      if (account.platform === 'TIKTOK') {
        return sendError(res, 400, 'O TikTok ainda não suporta automações de comentário.')
      }
      patch['socialAccountId'] = account.id
    }

    if ('postExternalId' in req.body) patch['postExternalId'] = optStr(req.body['postExternalId'])

    if ('triggerType' in req.body) {
      const trigger = parseTrigger(req.body['triggerType'])
      if (!trigger) return sendError(res, 400, 'Tipo de gatilho inválido.')
      nextTrigger = trigger
      patch['triggerType'] = trigger
    }

    if ('actionChannel' in req.body) {
      const channel = parseChannel(req.body['actionChannel'])
      if (!channel) return sendError(res, 400, 'Canal de ação inválido.')
      nextChannel = channel
      patch['actionChannel'] = channel
    }

    if ('keywords' in req.body) {
      const keywords = parseKeywords(req.body['keywords'])
      if (keywords.error) return sendError(res, 400, keywords.error)
      nextKeywords = keywords.values
      patch['keywords'] = keywords.values
    }

    if ('publicTemplates' in req.body) {
      const parsed = parseTemplates(req.body['publicTemplates'], 'resposta pública')
      if (parsed.error) return sendError(res, 400, parsed.error)
      nextPublic = parsed.values
      patch['publicTemplates'] = parsed.values
    }

    if ('dmTemplates' in req.body) {
      const parsed = parseTemplates(req.body['dmTemplates'], 'mensagem direta')
      if (parsed.error) return sendError(res, 400, parsed.error)
      nextDm = parsed.values
      patch['dmTemplates'] = parsed.values
    }

    if ('shortLinkId' in req.body) {
      const linkId = optStr(req.body['shortLinkId'])
      if (linkId && !(await validateShortLink(userId, linkId))) {
        return sendError(res, 400, 'Link curto não encontrado.')
      }
      patch['shortLinkId'] = linkId
    }

    if ('cooldownMinutes' in req.body) {
      const cooldown = parseCooldown(req.body['cooldownMinutes'])
      if (cooldown === null) return sendError(res, 400, 'Cooldown inválido. Use entre 0 e 43200 minutos.')
      patch['cooldownMinutes'] = cooldown
    }

    if ('isActive' in req.body) patch['isActive'] = bool(req.body['isActive'], found.isActive)

    if ('triggerType' in req.body || 'keywords' in req.body) {
      if (nextTrigger === 'COMMENT_KEYWORD' && nextKeywords.length === 0) {
        return sendError(res, 400, 'Informe pelo menos uma palavra-chave para o gatilho por palavra-chave.')
      }
    }
    if ('actionChannel' in req.body || 'publicTemplates' in req.body || 'dmTemplates' in req.body) {
      if ((nextChannel === 'PUBLIC_REPLY' || nextChannel === 'BOTH') && nextPublic.length === 0) {
        return sendError(res, 400, 'Adicione pelo menos uma resposta pública.')
      }
      if ((nextChannel === 'DIRECT_MESSAGE' || nextChannel === 'BOTH') && nextDm.length === 0) {
        return sendError(res, 400, 'Adicione pelo menos uma mensagem direta.')
      }
    }

    if (Object.keys(patch).length === 0) return sendError(res, 400, 'Nada para atualizar.')

    const updated = await tb_automationRules
      .findOneAndUpdate({ id: automationId, userId }, { $set: patch }, { new: true })
      .lean()
    return sendData(res, updated)
  }

  static async duplicate(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const automationId = str(req.params['automationId'])

    const found = await tb_automationRules.findOne({ id: automationId, userId }).lean()
    if (!found) return sendError(res, 404, 'Automação não encontrada.')

    const account = await tb_socialAccounts.findOne({ id: found.socialAccountId, userId }).lean()
    if (!account) return sendError(res, 400, 'A conta social desta automação não existe mais. Edite a original antes de duplicar.')

    const suffix = ' (cópia)'
    const name = `${String(found.name ?? '').slice(0, 80 - suffix.length)}${suffix}`

    const created = await tb_automationRules.create({
      userId,
      socialAccountId: found.socialAccountId,
      name,
      postExternalId: found.postExternalId ?? null,
      triggerType: found.triggerType,
      keywords: found.keywords ?? [],
      actionChannel: found.actionChannel,
      publicTemplates: found.publicTemplates ?? [],
      dmTemplates: found.dmTemplates ?? [],
      shortLinkId: found.shortLinkId ?? null,
      cooldownMinutes: found.cooldownMinutes ?? 60,
      // Nasce pausada para o usuário revisar textos/links antes de ativar.
      isActive: false,
    })

    return sendData(res, created.toObject(), 201)
  }

  static async toggle(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const automationId = str(req.params['automationId'])

    const found = await tb_automationRules.findOne({ id: automationId, userId }).lean()
    if (!found) return sendError(res, 404, 'Automação não encontrada.')

    const nextState =
      typeof req.body?.['isActive'] === 'boolean' ? req.body['isActive'] === true : !found.isActive
    const updated = await tb_automationRules
      .findOneAndUpdate(
        { id: automationId, userId },
        { $set: { isActive: nextState } },
        { new: true },
      )
      .lean()
    return sendData(res, updated)
  }

  static async remove(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const automationId = str(req.params['automationId'])

    const removed = await tb_automationRules.findOneAndDelete({ id: automationId, userId }).lean()
    if (!removed) return sendError(res, 404, 'Automação não encontrada.')
    return sendData(res, { id: automationId, removed: true })
  }
}

export type { IAutomationRule }
