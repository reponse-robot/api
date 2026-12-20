import type { Request, Response } from 'express'
import tb_orders from '../../domains/schemas/tb_orders.ts'
import type { IOrder, OrderStatus, PaymentMethod } from '../../domains/schemas/tb_orders.ts'
import tb_products from '../../domains/schemas/tb_products.ts'
import tb_users from '../../domains/schemas/tb_users.ts'
import { authUserId, optStr, sendData, sendError, str } from '../../helpers/http.ts'

const STATUSES = ['pending', 'paid', 'canceled', 'refunded'] as const

export default class OrderController {
  static async listMine(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const orders = await tb_orders.find({ userId }).sort({ createdAt: -1 }).lean()
    return sendData(res, orders)
  }

  static async create(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const productId = str(req.body['productId'])
    const product = await tb_products.findOne({ id: productId, active: true }).lean()
    if (!product) return sendError(res, 404, 'Serviço indisponível no momento.')

    const existing = await tb_orders
      .findOne({ userId, productId, status: { $in: ['pending', 'paid'] } })
      .lean()

    if (existing?.status === 'paid') {
      return sendError(res, 409, 'Você já tem acesso a este serviço.')
    }

    if (existing) {
      return sendData(res, existing)
    }

    const method = str(req.body['paymentMethod'])
    const paymentMethod: PaymentMethod = (['pix', 'card', 'manual', 'contact'] as const).includes(
      method as PaymentMethod,
    )
      ? (method as PaymentMethod)
      : 'pix'

    const payload: Partial<IOrder> = {
      userId,
      productId: product.id,
      productTitle: product.title,
      productType: product.type,
      amount: product.price,
      status: product.price === 0 ? 'paid' : 'pending',
      paymentMethod,
      paidAt: product.price === 0 ? new Date() : null,
      notes: optStr(req.body['notes']),
    }

    const created = await tb_orders.create(payload)

    return sendData(res, created, 201)
  }

  static async cancel(req: Request, res: Response): Promise<Response> {
    const userId = authUserId(req)
    if (!userId) return sendError(res, 401, 'Sessão inválida.')

    const orderId = str(req.params['orderId'])
    const updated = await tb_orders
      .findOneAndUpdate(
        { id: orderId, userId, status: 'pending' },
        { $set: { status: 'canceled' } },
        { new: true },
      )
      .lean()

    if (!updated) return sendError(res, 404, 'Pedido pendente não encontrado.')
    return sendData(res, updated)
  }

  static async listAll(req: Request, res: Response): Promise<Response> {
    const status = str(req.query['status'])
    const validStatus = (STATUSES as readonly string[]).includes(status)
    const filter = validStatus ? { status: status as OrderStatus } : {}

    const orders = await tb_orders.find(filter).sort({ createdAt: -1 }).limit(300).lean()
    const userIds = [...new Set(orders.map((order) => order.userId))]
    const users = await tb_users.find({ id: { $in: userIds } }).lean()
    const byId = new Map(users.map((user) => [user.id, user]))

    return sendData(
      res,
      orders.map((order) => ({
        ...order,
        userName: byId.get(order.userId)?.name ?? 'Conta removida',
        userEmail: byId.get(order.userId)?.email ?? '—',
      })),
    )
  }

  static async updateStatus(req: Request, res: Response): Promise<Response> {
    const orderId = str(req.params['orderId'])
    const status = str(req.body['status'])

    if (!(STATUSES as readonly string[]).includes(status)) {
      return sendError(res, 400, 'Status inválido.')
    }

    const patch: Record<string, unknown> = {
      status,
      paidAt: status === 'paid' ? new Date() : null,
    }
    if ('notes' in req.body) patch['notes'] = optStr(req.body['notes'])

    const updated = await tb_orders
      .findOneAndUpdate({ id: orderId }, { $set: patch }, { new: true })
      .lean()

    if (!updated) return sendError(res, 404, 'Pedido não encontrado.')
    return sendData(res, updated)
  }
}
