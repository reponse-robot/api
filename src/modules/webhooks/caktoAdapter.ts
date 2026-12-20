/**
 * Traduz o webhook da Cakto para o formato normalizado do Comentou.
 *
 * A Cakto envia `{ secret, event, data }`, onde `data` traz a venda ou a
 * assinatura. Aqui o evento vira um `type` interno, o e-mail do cliente e o
 * plano saem de `data.customer` e `data.product`.
 */
import { env } from '../../config/env.ts'
import { str } from '../../helpers/http.ts'

const EVENT_MAP: Record<string, string> = {
  purchase_approved: 'subscription.activated',
  subscription_created: 'subscription.activated',
  subscription_renewed: 'subscription.renewed',
  subscription_late_recovered: 'subscription.renewed',
  subscription_late: 'subscription.past_due',
  subscription_renewal_refused: 'subscription.past_due',
  subscription_paused: 'subscription.canceled',
  subscription_canceled: 'subscription.canceled',
  refund: 'payment.refunded',
  chargeback: 'payment.chargeback',
}

/** Eventos que chegam mas não mudam acesso (log apenas). */
const IGNORED = new Set([
  'checkout_abandonment',
  'initiate_checkout',
  'pix_gerado',
  'boleto_gerado',
  'picpay_gerado',
  'purchase_refused',
  'purchase_email_failed',
  'refund_requested',
  'dispute_defense_requested',
  'smart_installment_refused',
])

export interface CaktoNormalized {
  eventId: string
  type: string
  email: string
  plan: string
  status: string
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  externalSubscriptionId: string | null
  customerName: string
  /** Timestamp do evento no provedor (quando enviado), para ordenar entregas. */
  eventAt: string | null
  /** Evento conhecido, mas sem efeito no acesso. */
  ignored: boolean
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Plano vendido: sempre pelo ID do produto na Cakto (variaveis de ambiente).
 * Sem heuristica de nome — nome de produto muda e nao e fonte de verdade.
 */
function resolvePlan(data: Record<string, unknown>): string {
  const product = asRecord(data['product']) ?? {}
  const productId = str(product['id'])

  if (env.CAKTO_PRODUCT_AGENCIA_ID && productId === env.CAKTO_PRODUCT_AGENCIA_ID) return 'agencia'
  if (env.CAKTO_PRODUCT_PRO_ID && productId === env.CAKTO_PRODUCT_PRO_ID) return 'pro'
  if (env.CAKTO_PRODUCT_CRIADOR_ID && productId === env.CAKTO_PRODUCT_CRIADOR_ID) return 'criador'
  return ''
}

export function isCaktoPayload(body: Record<string, unknown>): boolean {
  return typeof body['event'] === 'string' && asRecord(body['data']) !== null
}

export function normalizeCakto(body: Record<string, unknown>): CaktoNormalized | null {
  const event = str(body['event']).toLowerCase()
  const data = asRecord(body['data'])
  if (!event || !data) return null

  const customer = asRecord(data['customer']) ?? {}
  const subscription = asRecord(data['subscription']) ?? {}
  const email = str(customer['email']).toLowerCase()
  const type = EVENT_MAP[event] ?? ''

  const externalId = str(subscription['id']) || str(data['id'])
  const eventId = `${event}:${str(data['id']) || externalId || str(data['refId']) || email}`

  const end = str(subscription['next_payment_date']) || str(data['next_payment_date']) || null

  return {
    eventId,
    type,
    email,
    plan: resolvePlan(data),
    status: event === 'subscription_late' || event === 'subscription_renewal_refused' ? 'past_due' : 'active',
    currentPeriodStart: null,
    currentPeriodEnd: end,
    externalSubscriptionId: externalId || null,
    customerName: str(customer['name']) || email.split('@')[0] || 'Cliente Comentou',
    eventAt:
      str(data['createdAt']) ||
      str(data['created_at']) ||
      str(data['paidAt']) ||
      str(body['created_at']) ||
      null,
    ignored: IGNORED.has(event) || !type,
  }
}
