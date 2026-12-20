import type { Request, Response } from 'express'
import crypto from 'node:crypto'
import tb_users from '../../domains/schemas/tb_users.ts'
import tb_plans from '../../domains/schemas/tb_plans.ts'
import tb_subscriptions from '../../domains/schemas/tb_subscriptions.ts'
import tb_webhookEvents from '../../domains/schemas/tb_webhookEvents.ts'
import { env, isProduction } from '../../config/env.ts'
import { optStr, sendData, sendError, str } from '../../helpers/http.ts'
import { normalizePlanCode, planLabel } from '../../constants/planAccess.ts'
import type { SubscriptionStatus } from '../../domains/schemas/tb_subscriptions.ts'
import bcrypt from 'bcrypt'
import { sendAccessCredentialsEmail, notifyAdmin } from '../../helpers/email.ts'
import { isCaktoPayload, normalizeCakto } from './caktoAdapter.ts'
import { isAdminEmail } from '../users/adminEmails.ts'

function secretMatches(provided: string): boolean {
  if (!provided || !env.PAYMENT_WEBHOOK_SECRET) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(env.PAYMENT_WEBHOOK_SECRET)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

const ACTIVATION_EVENTS = ['subscription.activated', 'subscription.renewed', 'payment.succeeded']

/**
 * Senha provisória das contas criadas automaticamente por uma compra.
 * O comprador recebe a senha por e-mail e pode (deve) trocá-la depois em
 * Configurações → Alterar senha. Constante única para facilitar a troca.
 */
const DEFAULT_PURCHASE_PASSWORD = '12345678'
const CANCEL_EVENTS = ['subscription.canceled']
const REVOKE_EVENTS = [
  'subscription.expired',
  'subscription.revoked',
  'payment.refunded',
  'payment.chargeback',
]

/** Ordem dos planos para classificar mudança como upgrade ou downgrade. */
const PLAN_RANK: Record<string, number> = { free: 0, criador: 1, pro: 2, agencia: 3 }

function classifyPlanChange(previous: string, next: string): string | null {
  const prev = PLAN_RANK[normalizePlanCode(previous)] ?? 0
  const nxt = PLAN_RANK[normalizePlanCode(next)] ?? 0
  if (prev === nxt) return null
  return nxt > prev ? 'Upgrade de plano' : 'Downgrade de plano'
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null
  const parsed = new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function addMonth(date: Date): Date {
  const next = new Date(date)
  next.setUTCMonth(next.getUTCMonth() + 1)
  return next
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Webhook genérico de pagamento/assinatura.
 *
 * O provedor (PerfectPay, Cakto, Stripe...) deve ser traduzido para este
 * payload normalizado antes de chegar aqui:
 *
 * {
 *   eventId: "evt_123",                 // idempotência
 *   type: "subscription.activated",
 *   email: "cliente@exemplo.com",       // ou userId
 *   plan: "criador",                    // criador | pro | agencia
 *   status: "active",
 *   currentPeriodStart: "2026-12-08T...",
 *   currentPeriodEnd:   "2027-01-08T...",
 *   externalSubscriptionId: "sub_123"
 * }
 *
 * A autenticação é um segredo compartilhado (`x-webhook-secret`), como no
 * projeto modelo. Sem segredo em produção o endpoint fica indisponível.
 */
export default class PaymentWebhookController {
  static async receive(req: Request, res: Response): Promise<Response> {
    if (!env.PAYMENT_WEBHOOK_SECRET) {
      if (isProduction) {
        return sendError(res, 503, 'Webhook de pagamento não configurado.')
      }
    } else {
      const headerSecret = str(req.headers['x-webhook-secret'])
      const bodySecret = str(asRecord(req.body)?.['secret'])
      if (!secretMatches(headerSecret) && !secretMatches(bodySecret)) {
        return sendError(res, 401, 'Webhook não autorizado.')
      }
    }

    const provider = str(req.params['provider']).toLowerCase() || 'generic'
    const raw = asRecord(req.body)
    if (!raw) return sendError(res, 400, 'Payload inválido.')

    // A Cakto manda `{ secret, event, data }`; traduzimos para o formato interno.
    let body = raw
    if (provider === 'cakto') {
      if (!isCaktoPayload(raw)) return sendError(res, 400, 'Payload da Cakto inválido.')
      const event = normalizeCakto(raw)
      if (!event) return sendError(res, 400, 'Payload da Cakto inválido.')

      if (event.ignored) {
        await tb_webhookEvents
          .create({
            provider,
            providerEventId: event.eventId,
            type: str(raw['event']) || 'cakto.ignored',
            payload: { ...raw, secret: undefined },
            processedAt: new Date(),
          })
          .catch(() => undefined)
        return sendData(res, { received: true, ignored: true })
      }

      body = {
        eventId: event.eventId,
        type: event.type,
        email: event.email,
        plan: event.plan,
        status: event.status,
        currentPeriodStart: event.currentPeriodStart,
        currentPeriodEnd: event.currentPeriodEnd,
        externalSubscriptionId: event.externalSubscriptionId,
        customerName: event.customerName,
        eventAt: event.eventAt,
      }
    }

    const eventId = str(body['eventId']) || str(body['providerEventId'])
    const type = str(body['type'])
    if (!eventId) return sendError(res, 400, 'Informe o eventId do webhook.')
    if (!type) return sendError(res, 400, 'Informe o type do webhook.')

    // Nunca guarda o segredo no log.
    const { secret: _secret, ...payload } = body

    try {
      await tb_webhookEvents.create({
        provider,
        providerEventId: eventId,
        type,
        payload,
      })
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error
    }

    // Claim atômico: só uma entrega consegue marcar processingAt. Duas
    // entregas simultâneas do mesmo evento não aplicam o efeito duas vezes.
    // Um processingAt antigo (> 60s) é considerado travado e pode ser retomado.
    const claimNow = new Date()
    const staleBefore = new Date(claimNow.getTime() - 60_000)
    const claimed = await tb_webhookEvents
      .findOneAndUpdate(
        {
          provider,
          providerEventId: eventId,
          processedAt: null,
          $or: [{ processingAt: null }, { processingAt: { $lt: staleBefore } }],
        },
        { $set: { processingAt: claimNow } },
        { new: true },
      )
      .lean()

    if (!claimed) {
      const stored = await tb_webhookEvents.findOne({ provider, providerEventId: eventId }).lean()
      if (stored?.processedAt) {
        return sendData(res, { received: true, duplicate: true })
      }
      return sendError(res, 409, 'Evento em processamento. Tente novamente em instantes.')
    }

    try {
      const result = await applyEvent({ provider, type, body })
      await tb_webhookEvents.updateOne(
        { provider, providerEventId: eventId },
        { $set: { processedAt: new Date(), processingAt: null } },
      )
      return sendData(res, { received: true, ...result })
    } catch (error) {
      // Libera o claim e mantém processedAt nulo para que uma nova entrega
      // do mesmo evento possa tentar de novo.
      await tb_webhookEvents.updateOne(
        { provider, providerEventId: eventId },
        { $set: { processingAt: null } },
      )
      const message = error instanceof Error ? error.message : 'Falha ao processar webhook.'
      return sendError(res, 422, message)
    }
  }

  static async listEvents(_req: Request, res: Response): Promise<Response> {
    const events = await tb_webhookEvents.find().sort({ createdAt: -1 }).limit(100).lean()
    return sendData(res, events)
  }
}

/** Cria a conta do comprador já com o plano pago e dispara o e-mail de acesso. */
async function createUserFromPurchase(input: {
  email: string
  name: string
  plan: string
}): Promise<Record<string, unknown>> {
  if (!input.plan) {
    throw new Error(
      'Produto da Cakto sem plano vinculado. Configure CAKTO_PRODUCT_CRIADOR_ID, CAKTO_PRODUCT_PRO_ID e CAKTO_PRODUCT_AGENCIA_ID.',
    )
  }
  const plan = normalizePlanCode(input.plan)
  if (plan === 'free') throw new Error('O webhook não pode criar conta no plano free.')
  const passwordHash = await bcrypt.hash(DEFAULT_PURCHASE_PASSWORD, 10)
  const name = input.name || input.email.split('@')[0] || 'Cliente Comentou'

  const created = await tb_users.create({
    name,
    email: input.email,
    passwordHash,
    type: isAdminEmail(input.email) ? 'admin' : 'user',
    plan,
    status: 'active',
    emailVerified: true,
    planSource: 'webhook',
    planUpdatedAt: new Date(),
  })

  const user = created.toObject() as unknown as Record<string, unknown>

  // Envia as credenciais (e-mail + senha provisória) para o comprador.
  // Não bloqueia a resposta do webhook: a falha no envio não desfaz a conta,
  // e o suporte pode reenviar as credenciais depois.
  const credentialsPlanLabel = planLabel(plan)
  void sendAccessCredentialsEmail(
    input.email,
    name,
    DEFAULT_PURCHASE_PASSWORD,
    `${env.APP_URL.replace(/\/$/, '')}/login`,
    credentialsPlanLabel,
  )
    .then((result) => {
      console.log(
        `[webhook] e-mail de credenciais ${result.delivered ? 'enviado' : 'NÃO entregue'} para ${input.email}`,
      )
    })
    .catch((error: unknown) => {
      console.error('[webhook] falha ao enviar e-mail de credenciais:', error)
    })

  // Aviso interno: compra de quem ainda não tinha conta (cadastro automático).
  notifyAdmin('Nova assinatura — conta criada automaticamente', [
    ['Nome', name],
    ['E-mail', input.email],
    ['Plano', planLabel(plan)],
    ['Origem', 'webhook Cakto (compra sem conta)'],
  ])

  return user
}

function parseEventAt(body: Record<string, unknown>, now: Date): Date {
  const raw =
    str(body['eventAt']) ||
    str(body['occurredAt']) ||
    str(body['createdAt']) ||
    str(body['timestamp'])
  const parsed = parseDate(raw)
  if (!parsed) return now
  // Relógio do provedor adiantado não pode bloquear eventos futuros.
  return parsed.getTime() > now.getTime() ? now : parsed
}

async function applyEvent(input: {
  provider: string
  type: string
  body: Record<string, unknown>
}): Promise<{ plan: string; status: string; stale?: boolean }> {
  const { provider, type, body } = input

  const userId = str(body['userId'])
  const email = str(body['email']).toLowerCase()
  let user = userId
    ? await tb_users.findOne({ id: userId }).lean()
    : email
      ? await tb_users.findOne({ email }).lean()
      : null

  // Compra de quem ainda não tem conta: cria a conta já no plano vendido e
  // envia o e-mail para definir a senha.
  if (!user && email && ACTIVATION_EVENTS.includes(type)) {
    const rawPlan = str(body['plan'])
    if (!rawPlan) {
      throw new Error(
        'Produto da Cakto sem plano vinculado. Configure CAKTO_PRODUCT_CRIADOR_ID, CAKTO_PRODUCT_PRO_ID e CAKTO_PRODUCT_AGENCIA_ID.',
      )
    }
    const created = await createUserFromPurchase({
      email,
      name: str(body['customerName']),
      plan: rawPlan,
    })
    user = created as unknown as typeof user
  }

  if (!user) throw new Error('Usuário do webhook não encontrado.')
  const isAdmin = user.type === 'admin'

  const isActivation = ACTIVATION_EVENTS.includes(type)
  const isCancel = CANCEL_EVENTS.includes(type)
  const isRevoke = REVOKE_EVENTS.includes(type)
  if (!isActivation && !isCancel && !isRevoke) {
    throw new Error(`Tipo de evento não suportado: ${type}`)
  }

  const now = new Date()
  const eventTime = parseEventAt(body, now)
  const existing = await tb_subscriptions.findOne({ userId: user.id }).sort({ createdAt: -1 }).lean()

  // Ordenação: um evento mais antigo que o último já aplicado (ex.: ativação
  // atrasada depois de um reembolso) é registrado mas não sobrescreve o estado.
  if (existing?.lastEventAt && eventTime.getTime() < new Date(existing.lastEventAt).getTime()) {
    return { plan: normalizePlanCode(user.plan), status: existing.status, stale: true }
  }

  if (isActivation) {
    const rawPlan = str(body['plan']) || (existing?.planType ?? '')
    if (!rawPlan) {
      throw new Error(
        'Produto da Cakto sem plano vinculado. Configure CAKTO_PRODUCT_CRIADOR_ID, CAKTO_PRODUCT_PRO_ID e CAKTO_PRODUCT_AGENCIA_ID.',
      )
    }
    const plan = normalizePlanCode(rawPlan)
    if (plan === 'free') throw new Error('O webhook não pode ativar o plano free.')
    const planDoc = await tb_plans.findOne({ code: plan }).lean()
    if (!planDoc) throw new Error(`Plano "${plan}" não cadastrado no Comentou.`)

    const statusRaw = str(body['status']) || 'active'
    const status: SubscriptionStatus = (
      ['active', 'trialing', 'canceled', 'past_due', 'unpaid', 'incomplete'] as const
    ).includes(statusRaw as SubscriptionStatus)
      ? (statusRaw as SubscriptionStatus)
      : 'active'

    const start = parseDate(body['currentPeriodStart']) ?? now
    const end = parseDate(body['currentPeriodEnd']) ?? addMonth(start)
    const external = optStr(body['externalSubscriptionId'])

    if (existing) {
      await tb_subscriptions.updateOne(
        { id: existing.id },
        {
          $set: {
            provider,
            externalSubscriptionId: external ?? existing.externalSubscriptionId,
            planType: plan,
            status,
            currentPeriodStart: start,
            currentPeriodEnd: end,
            cancelAtPeriodEnd: false,
            lastEventAt: eventTime,
          },
        },
      )
    } else {
      await tb_subscriptions.create({
        userId: user.id,
        provider,
        externalSubscriptionId: external,
        planType: plan,
        status,
        currentPeriodStart: start,
        currentPeriodEnd: end,
        cancelAtPeriodEnd: false,
        lastEventAt: eventTime,
      })
    }

    if (!isAdmin) {
      await tb_users.updateOne(
        { id: user.id },
        {
          $set: {
            plan,
            manualAccess: false,
            planSource: 'webhook',
            planUpdatedAt: now,
          },
        },
      )
    }

    // Aviso interno: assinatura nova, renovação, upgrade ou downgrade.
    const previousPlan = normalizePlanCode(
      (existing?.planType as string | undefined) ?? (user.plan as string | undefined) ?? 'free',
    )
    const change = classifyPlanChange(previousPlan, plan)
    const kind = change
      ? `${change} (webhook)`
      : previousPlan === 'free'
        ? 'Nova assinatura (webhook)'
        : 'Assinatura renovada/reativada (webhook)'
    notifyAdmin(kind, [
      ['Nome', String(user.name ?? '')],
      ['E-mail', String(user.email ?? '')],
      ['Plano anterior', planLabel(previousPlan)],
      ['Plano atual', planLabel(plan)],
      ['Status', status],
      ['Origem', `webhook ${provider} · evento ${type}`],
    ])

    return { plan: isAdmin ? normalizePlanCode(user.plan) : plan, status }
  }

  if (isCancel) {
    if (existing) {
      await tb_subscriptions.updateOne(
        { id: existing.id },
        { $set: { status: 'canceled', cancelAtPeriodEnd: true, lastEventAt: eventTime } },
      )
    }
    // Mantém o plano até o fim do período pago; o vencimento derruba depois.
    if (!isAdmin) {
      await tb_users.updateOne(
        { id: user.id },
        { $set: { planSource: 'webhook', planUpdatedAt: now } },
      )
    }
    notifyAdmin('Assinatura cancelada (webhook)', [
      ['Nome', String(user.name ?? '')],
      ['E-mail', String(user.email ?? '')],
      ['Plano', planLabel(String(user.plan ?? 'free'))],
      ['Observação', 'O plano permanece até o fim do período já pago.'],
      ['Origem', `webhook ${provider} · evento ${type}`],
    ])
    return { plan: normalizePlanCode(user.plan), status: 'canceled' }
  }

  // Revogação (reembolso, chargeback, expiração): perde o acesso na hora.
  // Uma liberação MANUAL do admin (manualAccess) é preservada — o admin é a
  // última palavra, como no projeto modelo.
  if (existing) {
    await tb_subscriptions.updateOne(
      { id: existing.id },
      { $set: { status: 'canceled', cancelAtPeriodEnd: false, lastEventAt: eventTime } },
    )
  }

  if (isAdmin || user.manualAccess === true) {
    return { plan: normalizePlanCode(user.plan), status: 'canceled' }
  }

  await tb_users.updateOne(
    { id: user.id },
    {
      $set: {
        plan: 'free',
        manualAccess: false,
        planSource: 'webhook',
        planUpdatedAt: now,
      },
    },
  )

  notifyAdmin('Plano revogado — downgrade para Free (webhook)', [
    ['Nome', String(user.name ?? '')],
    ['E-mail', String(user.email ?? '')],
    ['Plano anterior', planLabel(String(user.plan ?? 'free'))],
    ['Plano atual', 'Free'],
    ['Motivo', type],
    ['Origem', `webhook ${provider}`],
  ])

  return { plan: 'free', status: 'canceled' }
}
