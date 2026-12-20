import crypto from 'node:crypto'
import type { Request, Response } from 'express'
import tb_shortLinks, { type IShortLink } from '../../domains/schemas/tb_shortLinks.ts'
import tb_linkClicks from '../../domains/schemas/tb_linkClicks.ts'
import tb_automationRules from '../../domains/schemas/tb_automationRules.ts'
import { env } from '../../config/env.ts'
import { authUserId, optStr, sendData, sendError, str } from '../../helpers/http.ts'
import { hashIp } from '../../helpers/crypto.ts'

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/

function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 40)
}

function generateSlug(): string {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const slug = crypto.randomBytes(5).toString('hex').slice(0, 8)
    if (slug.length >= 3) return slug
  }
  return crypto.randomUUID().replace(/-/g, '').slice(0, 10)
}

function parseTargetUrl(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 1000) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

function withShortUrl<T extends { slug: string }>(link: T): T & { shortUrl: string } {
  return { ...link, shortUrl: `${env.SHORT_DOMAIN}/r/${link.slug}` }
}

export default class ShortLinkController {
  static async list(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const [links, clickRows] = await Promise.all([
      tb_shortLinks.find({ userId }).sort({ createdAt: -1 }).lean(),
      tb_linkClicks.aggregate<{ _id: string; count: number }>([
        { $match: { userId, clickedAt: { $gte: since } } },
        { $group: { _id: '$linkId', count: { $sum: 1 } } },
      ]),
    ])
    const clicks7dByLink = new Map(clickRows.map((row) => [row._id, row.count]))

    return sendData(
      res,
      links.map((link) => withShortUrl({ ...link, clicks7d: clicks7dByLink.get(link.id) ?? 0 })),
    )
  }

  static async create(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const targetUrl = parseTargetUrl(str(req.body['targetUrl']))
    if (!targetUrl) return sendError(res, 400, 'Informe uma URL de destino http(s) válida.')
    const title = str(req.body['title']).slice(0, 120)

    const requestedSlug = str(req.body['slug'])
    let slug = ''
    if (requestedSlug) {
      slug = normalizeSlug(requestedSlug)
      if (!SLUG_PATTERN.test(slug)) {
        return sendError(res, 400, 'Slug inválido. Use de 3 a 40 caracteres entre letras, números e hífen.')
      }
      const existing = await tb_shortLinks.findOne({ slug }).lean()
      if (existing) return sendError(res, 409, 'Já existe um link curto com este slug.')
    } else {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const candidate = generateSlug()
        const existing = await tb_shortLinks.findOne({ slug: candidate }).lean()
        if (!existing) {
          slug = candidate
          break
        }
      }
      if (!slug) return sendError(res, 500, 'Não foi possível gerar um slug único. Tente novamente.')
    }

    const created = await tb_shortLinks.create({
      userId,
      slug,
      title,
      targetUrl,
    })

    return sendData(res, withShortUrl(created.toObject() as unknown as IShortLink & { slug: string }), 201)
  }

  static async update(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const linkId = str(req.params['linkId'])

    const found = await tb_shortLinks.findOne({ id: linkId, userId }).lean()
    if (!found) return sendError(res, 404, 'Link curto não encontrado.')

    const patch: Record<string, unknown> = {}
    if ('title' in req.body) patch['title'] = str(req.body['title']).slice(0, 120)
    if ('targetUrl' in req.body) {
      const targetUrl = parseTargetUrl(str(req.body['targetUrl']))
      if (!targetUrl) return sendError(res, 400, 'Informe uma URL de destino http(s) válida.')
      patch['targetUrl'] = targetUrl
    }
    if ('slug' in req.body) {
      const slug = normalizeSlug(str(req.body['slug']))
      if (!SLUG_PATTERN.test(slug)) {
        return sendError(res, 400, 'Slug inválido. Use de 3 a 40 caracteres entre letras, números e hífen.')
      }
      if (slug !== found.slug) {
        const duplicate = await tb_shortLinks.findOne({ slug, id: { $ne: linkId } }).lean()
        if (duplicate) return sendError(res, 409, 'Já existe um link curto com este slug.')
        patch['slug'] = slug
      }
    }

    if (Object.keys(patch).length === 0) return sendError(res, 400, 'Nada para atualizar.')

    const updated = await tb_shortLinks
      .findOneAndUpdate({ id: linkId, userId }, { $set: patch }, { new: true })
      .lean()
    return sendData(res, withShortUrl(updated as unknown as IShortLink))
  }

  static async remove(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const linkId = str(req.params['linkId'])

    const found = await tb_shortLinks.findOne({ id: linkId, userId }).lean()
    if (!found) return sendError(res, 404, 'Link curto não encontrado.')

    await Promise.all([
      tb_linkClicks.deleteMany({ linkId, userId }),
      tb_automationRules.updateMany({ userId, shortLinkId: linkId }, { $set: { shortLinkId: null } }),
      tb_shortLinks.deleteOne({ id: linkId, userId }),
    ])
    return sendData(res, { id: linkId, removed: true })
  }

  static async clicks(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')
    const linkId = str(req.params['linkId'])

    const link = await tb_shortLinks.findOne({ id: linkId, userId }).lean()
    if (!link) return sendError(res, 404, 'Link curto não encontrado.')

    const [clicks, uniqueIps] = await Promise.all([
      tb_linkClicks.find({ linkId, userId }).sort({ clickedAt: -1 }).limit(100).lean(),
      tb_linkClicks.distinct('ipHash', { linkId, userId, ipHash: { $ne: null } }),
    ])

    return sendData(res, {
      link: withShortUrl(link),
      totalClicks: link.totalClicks,
      uniqueVisitors: uniqueIps.length,
      clicks,
    })
  }

  /** Redirecionamento público /r/:slug com registro de clique (IP apenas em hash). */
  static async redirect(req: Request, res: Response): Promise<Response | void> {
    const slug = str(req.params['slug']).toLowerCase()
    if (!slug) return sendError(res, 404, 'Link não encontrado.')

    const link = await tb_shortLinks.findOne({ slug }).lean()
    if (!link) return sendError(res, 404, 'Link não encontrado.')

    const now = new Date()
    const forwarded = str(req.headers['x-forwarded-for']).split(',')[0]?.trim()
    const ipHash = hashIp(forwarded || req.ip || null)
    const userAgent = optStr(req.headers['user-agent'])?.slice(0, 500) ?? null
    const referer = optStr(req.headers['referer'])?.slice(0, 500) ?? null

    await Promise.allSettled([
      tb_linkClicks.create({
        linkId: link.id,
        userId: link.userId,
        slug: link.slug,
        ipHash,
        userAgent,
        referer,
        clickedAt: now,
      }),
      tb_shortLinks.updateOne(
        { id: link.id },
        { $inc: { totalClicks: 1 }, $set: { lastClickAt: now } },
      ),
    ])

    res.redirect(302, link.targetUrl)
  }
}
