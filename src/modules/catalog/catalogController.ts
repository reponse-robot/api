import type { Request, Response } from 'express'
import tb_plans from '../../domains/schemas/tb_plans.ts'
import tb_products from '../../domains/schemas/tb_products.ts'
import tb_orders from '../../domains/schemas/tb_orders.ts'
import tb_users from '../../domains/schemas/tb_users.ts'
import { authUserId, bool, num, optStr, sendData, sendError, str } from '../../helpers/http.ts'
import { ensureCatalogSeed, legacyCodesForPlan } from './catalogSeed.ts'
import {
  MAX_ACTIVE_PLANS,
  NO_PLAN_CODE,
  defaultResourcesForPlan,
  fillPlanResources,
  type PlanResources,
} from '../../constants/planAccess.ts'

const PRODUCT_TYPES = ['course', 'orientation', 'mentorship', 'consulting'] as const

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
}

async function uniqueSlug(base: string, ignoreId?: string): Promise<string> {
  const root = base || 'servico'
  let candidate = root
  let suffix = 2
  for (;;) {
    const found = await tb_products.findOne({ slug: candidate }).lean()
    if (!found || (ignoreId && found.id === ignoreId)) return candidate
    candidate = `${root}-${suffix}`
    suffix += 1
  }
}

async function paidProductIds(userId: string): Promise<Set<string>> {
  const orders = await tb_orders.find({ userId, status: 'paid' }).lean()
  return new Set(orders.map((order) => order.productId))
}

function parseIncludes(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => str(item)).filter(Boolean).slice(0, 12)
}

function parseFeatures(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => str(item)).filter(Boolean).slice(0, 30)
}

function parseResources(value: unknown, fallback: PlanResources): PlanResources {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback
  return fillPlanResources(value as Record<string, boolean>, fallback)
}

export default class CatalogController {
  static async listPlans(req: Request, res: Response): Promise<Response> {
    await ensureCatalogSeed()
    const includeAll = str(req.query['all']) === '1' && req.auth?.type === 'admin'
    const filter = includeAll ? {} : { active: true }
    const plans = await tb_plans.find(filter).sort({ position: 1, priceMonthly: 1 }).lean()
    return sendData(res, plans)
  }

  static async listProducts(req: Request, res: Response): Promise<Response> {
    await ensureCatalogSeed()

    const userId = authUserId(req)
    const isAdmin = req.auth?.type === 'admin'
    const type = str(req.query['type'])

    const filter: Record<string, unknown> = {}
    if (!isAdmin) filter['active'] = true
    if ((PRODUCT_TYPES as readonly string[]).includes(type)) filter['type'] = type

    const products = await tb_products.find(filter).sort({ position: 1, createdAt: 1 }).lean()
    const owned = userId ? await paidProductIds(userId) : new Set<string>()

    return sendData(
      res,
      products.map((product) => {
        const hasAccess = product.price === 0 || owned.has(product.id)
        const { accessUrl, ...rest } = product
        return {
          ...rest,
          accessUrl: hasAccess ? accessUrl : null,
          owned: hasAccess,
        }
      }),
    )
  }

  static async getProduct(req: Request, res: Response): Promise<Response> {
    const slug = str(req.params['slug'])
    const found = await tb_products.findOne({ slug }).lean()
    if (!found) return sendError(res, 404, 'Serviço não encontrado.')

    const userId = authUserId(req)
    const owned = userId ? (await paidProductIds(userId)).has(found.id) : false
    const hasAccess = found.price === 0 || owned || req.auth?.type === 'admin'

    const { accessUrl, ...rest } = found
    return sendData(res, { ...rest, accessUrl: hasAccess ? accessUrl : null, owned: hasAccess })
  }

  static async createPlan(req: Request, res: Response): Promise<Response> {
    await ensureCatalogSeed()

    const name = str(req.body['name'])
    const code = slugify(str(req.body['code']) || name)
    const priceMonthly = num(req.body['priceMonthly'])
    const monthlyQuota = num(req.body['monthlyQuota'])
    const maxAccounts = num(req.body['maxSocialAccounts'])
    const active = bool(req.body['active'], true)

    if (name.length < 2) return sendError(res, 400, 'Informe o nome do plano.')
    if (code.length < 2) return sendError(res, 400, 'Informe um código válido para o plano.')
    if (code === NO_PLAN_CODE) {
      return sendError(res, 400, 'O código "free" é reservado para "sem plano" e não pode ser usado.')
    }
    if (!Number.isFinite(priceMonthly) || priceMonthly <= 0) {
      return sendError(res, 400, 'Informe um preço mensal maior que zero. Não existe plano gratuito.')
    }
    if (!Number.isFinite(monthlyQuota) || Math.floor(monthlyQuota) < 1) {
      return sendError(res, 400, 'Informe uma cota mensal de execuções maior que zero.')
    }
    if (!Number.isFinite(maxAccounts) || Math.floor(maxAccounts) < 1) {
      return sendError(res, 400, 'Informe um limite de contas sociais maior ou igual a 1.')
    }

    const existing = await tb_plans.findOne({ code }).lean()
    if (existing) return sendError(res, 409, 'Já existe um plano com este código.')

    if (active && (await tb_plans.countDocuments({ active: true })) >= MAX_ACTIVE_PLANS) {
      return sendError(
        res,
        400,
        `Limite de ${MAX_ACTIVE_PLANS} planos comerciais ativos atingido. Desative ou remova um plano antes de criar outro.`,
        { code: 'PLAN_LIMIT_REACHED' },
      )
    }

    const created = await tb_plans.create({
      code,
      name,
      tagline: str(req.body['tagline']),
      priceMonthly: Math.round(priceMonthly * 100) / 100,
      features: parseFeatures(req.body['features']),
      resources: parseResources(req.body['resources'], defaultResourcesForPlan(code)),
      monthlyQuota: Math.floor(monthlyQuota),
      maxSocialAccounts: Math.floor(maxAccounts),
      highlight: bool(req.body['highlight']),
      position: Number.isFinite(num(req.body['position'])) ? num(req.body['position']) : 0,
      active,
    })

    return sendData(res, created.toObject(), 201)
  }

  static async updatePlan(req: Request, res: Response): Promise<Response> {
    const planId = str(req.params['planId'])
    const found = await tb_plans.findOne({ id: planId }).lean()
    if (!found) return sendError(res, 404, 'Plano não encontrado.')

    const patch: Record<string, unknown> = {}

    if ('name' in req.body) {
      const name = str(req.body['name'])
      if (name.length < 2) return sendError(res, 400, 'Informe o nome do plano.')
      patch['name'] = name
    }
    if ('tagline' in req.body) patch['tagline'] = str(req.body['tagline'])
    if ('priceMonthly' in req.body) {
      const priceMonthly = num(req.body['priceMonthly'])
      if (!Number.isFinite(priceMonthly) || priceMonthly <= 0) {
        return sendError(res, 400, 'Informe um preço mensal maior que zero. Não existe plano gratuito.')
      }
      patch['priceMonthly'] = Math.round(priceMonthly * 100) / 100
    }
    if ('features' in req.body) patch['features'] = parseFeatures(req.body['features'])
    if ('highlight' in req.body) patch['highlight'] = bool(req.body['highlight'])
    if ('active' in req.body) {
      const nextActive = bool(req.body['active'], true)
      if (nextActive && !found.active) {
        const activeCount = await tb_plans.countDocuments({ active: true, id: { $ne: planId } })
        if (activeCount >= MAX_ACTIVE_PLANS) {
          return sendError(
            res,
            400,
            `Limite de ${MAX_ACTIVE_PLANS} planos comerciais ativos atingido. Desative outro plano antes de reativar este.`,
            { code: 'PLAN_LIMIT_REACHED' },
          )
        }
      }
      patch['active'] = nextActive
    }
    if ('position' in req.body) {
      const position = num(req.body['position'])
      patch['position'] = Number.isFinite(position) ? position : 0
    }
    if ('resources' in req.body) {
      const current = fillPlanResources(found.resources, defaultResourcesForPlan(found.code))
      patch['resources'] = parseResources(req.body['resources'], current)
    }
    if ('monthlyQuota' in req.body) {
      const quota = num(req.body['monthlyQuota'])
      if (!Number.isFinite(quota) || quota < 1) {
        return sendError(res, 400, 'Informe uma cota mensal de execuções maior que zero.')
      }
      patch['monthlyQuota'] = Math.floor(quota)
    }
    if ('maxSocialAccounts' in req.body) {
      const maxAccounts = num(req.body['maxSocialAccounts'])
      if (!Number.isFinite(maxAccounts) || maxAccounts < 1) {
        return sendError(res, 400, 'Informe um limite de contas válido.')
      }
      patch['maxSocialAccounts'] = Math.floor(maxAccounts)
    }

    const updated = await tb_plans.findOneAndUpdate({ id: planId }, { $set: patch }, { new: true }).lean()
    return sendData(res, updated)
  }

  static async removePlan(req: Request, res: Response): Promise<Response> {
    const planId = str(req.params['planId'])
    const found = await tb_plans.findOne({ id: planId }).lean()
    if (!found) return sendError(res, 404, 'Plano não encontrado.')
    if (found.code === NO_PLAN_CODE) {
      return sendError(res, 400, 'O código "free" é reservado para "sem plano" e não é um plano comercial.')
    }

    const planCodes = legacyCodesForPlan(found.code)
    const userCount = await tb_users.countDocuments({ plan: { $in: planCodes } })

    if (userCount > 0) {
      // Preserva quem já está no plano: desativa a venda em vez de excluir.
      const updated = await tb_plans
        .findOneAndUpdate({ id: planId }, { $set: { active: false } }, { new: true })
        .lean()
      return sendData(res, { ...updated, archived: true, users: userCount })
    }

    await tb_plans.deleteOne({ id: planId })
    return sendData(res, { id: planId, removed: true })
  }

  static async createProduct(req: Request, res: Response): Promise<Response> {
    const title = str(req.body['title'])
    const type = str(req.body['type']) as (typeof PRODUCT_TYPES)[number]
    const price = num(req.body['price'])
    const summary = str(req.body['summary'])

    if (title.length < 3) return sendError(res, 400, 'Informe o nome do serviço.')
    if (!(PRODUCT_TYPES as readonly string[]).includes(type)) {
      return sendError(res, 400, 'Tipo inválido. Use curso, orientação, acompanhamento ou consultoria.')
    }
    if (!Number.isFinite(price) || price < 0) return sendError(res, 400, 'Informe um preço válido.')

    const slug = await uniqueSlug(slugify(str(req.body['slug']) || title))
    const compareAt = num(req.body['compareAtPrice'])

    const created = await tb_products.create({
      slug,
      type,
      title,
      summary,
      description: optStr(req.body['description']),
      price,
      compareAtPrice: Number.isFinite(compareAt) ? compareAt : null,
      durationLabel: optStr(req.body['durationLabel']),
      formatLabel: optStr(req.body['formatLabel']),
      includes: parseIncludes(req.body['includes']),
      accessUrl: optStr(req.body['accessUrl']),
      featured: bool(req.body['featured']),
      active: bool(req.body['active'], true),
      position: Number.isFinite(num(req.body['position'])) ? num(req.body['position']) : 0,
    })

    return sendData(res, created.toObject(), 201)
  }

  static async updateProduct(req: Request, res: Response): Promise<Response> {
    const productId = str(req.params['productId'])
    const found = await tb_products.findOne({ id: productId }).lean()
    if (!found) return sendError(res, 404, 'Serviço não encontrado.')

    const patch: Record<string, unknown> = {}

    if ('title' in req.body) {
      const title = str(req.body['title'])
      if (title.length < 3) return sendError(res, 400, 'Informe o nome do serviço.')
      patch['title'] = title
      if ('slug' in req.body) {
        patch['slug'] = await uniqueSlug(slugify(str(req.body['slug']) || title), productId)
      }
    }

    if ('type' in req.body) {
      const type = str(req.body['type'])
      if (!(PRODUCT_TYPES as readonly string[]).includes(type)) {
        return sendError(res, 400, 'Tipo inválido.')
      }
      patch['type'] = type
    }

    if ('price' in req.body) {
      const price = num(req.body['price'])
      if (!Number.isFinite(price) || price < 0) return sendError(res, 400, 'Informe um preço válido.')
      patch['price'] = price
    }

    if ('compareAtPrice' in req.body) {
      const compareAt = num(req.body['compareAtPrice'])
      patch['compareAtPrice'] = Number.isFinite(compareAt) ? compareAt : null
    }

    for (const key of ['summary', 'durationLabel', 'formatLabel', 'accessUrl'] as const) {
      if (key in req.body) patch[key] = optStr(req.body[key]) ?? (key === 'summary' ? '' : null)
    }

    if ('description' in req.body) patch['description'] = optStr(req.body['description'])
    if ('includes' in req.body) patch['includes'] = parseIncludes(req.body['includes'])
    if ('featured' in req.body) patch['featured'] = bool(req.body['featured'])
    if ('active' in req.body) patch['active'] = bool(req.body['active'], true)
    if ('position' in req.body) {
      const position = num(req.body['position'])
      patch['position'] = Number.isFinite(position) ? position : 0
    }

    const updated = await tb_products.findOneAndUpdate(
      { id: productId },
      { $set: patch },
      { new: true },
    ).lean()

    return sendData(res, updated)
  }

  static async removeProduct(req: Request, res: Response): Promise<Response> {
    const productId = str(req.params['productId'])

    const pending = await tb_orders.countDocuments({
      productId,
      status: { $in: ['pending', 'paid'] },
    })

    if (pending > 0) {
      // Mantém o histórico: em vez de excluir, desativa a venda.
      const updated = await tb_products.findOneAndUpdate(
        { id: productId },
        { $set: { active: false, featured: false } },
        { new: true },
      ).lean()
      if (!updated) return sendError(res, 404, 'Serviço não encontrado.')
      return sendData(res, { ...updated, archived: true })
    }

    const removed = await tb_products.findOneAndDelete({ id: productId }).lean()
    if (!removed) return sendError(res, 404, 'Serviço não encontrado.')
    return sendData(res, { id: productId, removed: true })
  }
}
