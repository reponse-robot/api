import crypto from 'node:crypto'

// ============================================================================
// Normalização do webhook da Cakto + allowlist (LGPD) + chave de idempotência.
//
//   • Webhook V2 entrega `data` como ARRAY (principal + bumps/upsell/downsell)
//     → 1 evento por elemento.
//   • A Cakto NÃO envia id de evento → a chave idempotente é DERIVADA.
//   • Allowlist: nunca guardamos `secret`, CPF/documento, telefone, endereço,
//     cartão nem o bloco do meio de pagamento (pode conter dados do portador).
// ============================================================================

export type CaktoEventAction = 'activate' | 'cancel' | 'past_due' | 'revoke' | 'ignore'

export interface CaktoEventClassification {
  action: CaktoEventAction
  reason: string | null
}

export interface CaktoEnvelopeItem {
  event: string
  data: Record<string, unknown>
  itemIndex: number
}

export interface CaktoEventInfo {
  event: string
  action: CaktoEventAction
  actionReason: string | null
  orderId: string | null
  orderStatus: string | null
  email: string | null
  customerName: string | null
  productId: string | null
  productName: string | null
  offerId: string | null
  amount: number | null
  externalSubscriptionId: string | null
  currentPeriodEnd: string | null
  eventAt: string | null
}

const ACTIVATION_EVENTS = new Set([
  'purchase_approved',
  'subscription_created',
  'subscription_renewed',
  'subscription_late_recovered',
])

const CANCEL_EVENTS = new Set(['subscription_paused', 'subscription_canceled'])

const PAST_DUE_EVENTS = new Set(['subscription_late', 'subscription_renewal_refused'])

const REVOKE_EVENTS = new Set(['refund', 'chargeback'])

/** Eventos de ciclo de vida que podem chegar antes do provisionamento. */
export const CAKTO_LIFECYCLE_EVENT_NAMES = [
  ...CANCEL_EVENTS,
  ...PAST_DUE_EVENTS,
  ...REVOKE_EVENTS,
] as const

/** Eventos conhecidos que chegam mas não mudam acesso (log/ignorado). */
const IGNORED_EVENTS = new Set([
  'checkout_abandonment',
  'initiate_checkout',
  'pix_gerado',
  'boleto_gerado',
  'picpay_gerado',
  'openfinance_nubank_gerado',
  'oxxo_gerado',
  'spei_gerado',
  'pse_gerado',
  'nequi_gerado',
  'pix_expirado',
  'purchase_refused',
  'purchase_email_failed',
  'refund_requested',
  'dispute_defense_requested',
  'smart_installment_refused',
])

/** Classifica o nome do evento Cakto na ação de domínio correspondente. */
export function classifyCaktoEvent(eventName: string): CaktoEventClassification {
  const event = eventName.trim().toLowerCase()
  if (ACTIVATION_EVENTS.has(event)) return { action: 'activate', reason: null }
  if (CANCEL_EVENTS.has(event)) return { action: 'cancel', reason: null }
  if (PAST_DUE_EVENTS.has(event)) return { action: 'past_due', reason: null }
  if (REVOKE_EVENTS.has(event)) return { action: 'revoke', reason: null }
  if (IGNORED_EVENTS.has(event)) return { action: 'ignore', reason: 'not-actionable' }
  return { action: 'ignore', reason: 'unsupported-event' }
}

const ALLOWED_PATHS: readonly string[] = [
  // Pedido
  'id',
  'refId',
  'status',
  'offer_type',
  'checkout',
  'callback',
  'parent_order',
  'affiliate',
  // Valores (atenção: amount/baseAmount/fees são número; discount etc. string)
  'baseAmount',
  'amount',
  'currency',
  'fees',
  'discount',
  'charged_fees',
  'interest',
  'additionalInstallmentInterest',
  'installments',
  'couponCode',
  'reason',
  'paymentMethod',
  'paymentMethodName',
  // Datas
  'createdAt',
  'created_at',
  'due_date',
  'paidAt',
  'refundedAt',
  'chargedbackAt',
  'canceledAt',
  'updatedAt',
  // Correlação (única PII permitida — e-mail/nome; retenção curta)
  'customer.id',
  'customer.name',
  'customer.email',
  // `checkout_abandonment` usa `customerEmail` (forma própria, sem `data.id`)
  'customerEmail',
  // Rastreio (sem PII pessoal)
  'sck',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  // Produto/oferta (fonte do plano no catálogo local)
  'product.id',
  'product.short_id',
  'product.name',
  'product.type',
  'product.status',
  'offer.id',
  'offer.name',
  'offer.price',
  // Assinatura (NÃO-autoritativa: o mapeamento local/API é a fonte)
  'subscription.id',
  'subscription.status',
  'subscription.current_period',
  'subscription.recurrence_period',
  'subscription.quantity_recurrences',
  'subscription.next_payment_date',
  'subscription.start_date',
  'subscription.end_date',
  'subscription.canceledAt',
  'subscription.paymentMethod',
  'subscription.paid_payments_quantity',
  'subscription.trial_days',
  'next_payment_date',
  'subscription_period',
]

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

export function readPath(source: unknown, path: string): unknown {
  let current: unknown = source
  for (const key of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

export function pickString(source: unknown, ...paths: string[]): string | null {
  for (const path of paths) {
    const value = readPath(source, path)
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.')
  let current = target
  for (let index = 0; index < keys.length - 1; index += 1) {
    const key = keys[index]
    if (!key) return
    if (!asRecord(current[key])) current[key] = {}
    current = current[key] as Record<string, unknown>
  }
  const last = keys[keys.length - 1]
  if (last) current[last] = value
}

/**
 * Reduz o `data` aos campos permitidos (allowlist LGPD). Remove `secret`,
 * documento, telefone, endereço, nascimento e qualquer bloco de pagamento.
 */
export function allowlistCaktoPayload(data: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const path of ALLOWED_PATHS) {
    const value = readPath(data, path)
    if (isPrimitive(value) && value !== '') setPath(result, path, value)
  }
  return result
}

/** Normaliza o envelope `{ secret, event, data }`; `data` pode ser array (V2). */
export function normalizeCaktoEvents(parsedBody: unknown): CaktoEnvelopeItem[] {
  const body = asRecord(parsedBody)
  if (!body) return []
  const event = typeof body['event'] === 'string' ? body['event'].trim().toLowerCase() : ''
  if (!event) return []

  const data = body['data']
  if (Array.isArray(data)) {
    const items: CaktoEnvelopeItem[] = []
    for (let index = 0; index < data.length; index += 1) {
      const record = asRecord(data[index])
      if (record) items.push({ event, data: record, itemIndex: index })
    }
    return items
  }

  const record = asRecord(data)
  return record ? [{ event, data: record, itemIndex: 0 }] : []
}

function stableHash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 32)
}

/**
 * Chave idempotente derivada:
 *   • `event:orderId` — estável por pedido (a mesma transição reentregue deduplica)
 *   • `event:orderId:current_period` — renovação recorrente no mesmo pedido
 *   • sem orderId → hash estável da allowlist (deduplica reentrega idêntica)
 */
export function buildCaktoEventKey(eventName: string, data: unknown): string {
  const event = eventName.trim().toLowerCase()
  const orderId = pickString(data, 'id', 'order.id')
  const rawPeriod = readPath(data, 'subscription.current_period')
  const period =
    typeof rawPeriod === 'number' && Number.isFinite(rawPeriod)
      ? String(rawPeriod)
      : pickString(data, 'subscription.current_period')

  if (orderId) {
    return period ? `${event}:${orderId}:${period}` : `${event}:${orderId}`
  }

  return `${event}:${stableHash(allowlistCaktoPayload(data))}`
}

export function normalizeCaktoStatus(data: unknown): string | null {
  const status = pickString(data, 'status')
  return status ? status.trim().toLowerCase() : null
}

/** Datas da Cakto vêm em ISO 8601 (com fuso) — aceita epoch/`YYYY-MM-DD` por robustez. */
export function parseCaktoDate(source: unknown, ...paths: string[]): Date | null {
  for (const path of paths) {
    const value = readPath(source, path)
    if (typeof value === 'number' && Number.isFinite(value)) {
      return new Date(value < 1e12 ? value * 1000 : value)
    }
    if (typeof value === 'string' && value.trim()) {
      const trimmed = value.trim()
      if (/^\d+$/.test(trimmed)) {
        const numeric = Number(trimmed)
        return new Date(numeric < 1e12 ? numeric * 1000 : numeric)
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        const parsed = new Date(`${trimmed}T00:00:00.000Z`)
        return Number.isNaN(parsed.getTime()) ? null : parsed
      }
      const parsed = new Date(trimmed)
      if (!Number.isNaN(parsed.getTime())) return parsed
    }
  }
  return null
}

/**
 * `eventAt` derivado SOMENTE de campos de OCORRÊNCIA do evento (não de
 * `createdAt`, que em eventos de assinatura é a criação da assinatura e pode
 * ser anterior à última renovação). Sem campo de ocorrência → null; o
 * processador cai em `receivedAt`/agora e NÃO aplica teste de stale.
 */
export function resolveCaktoEventAt(eventName: string, data: unknown): string | null {
  const event = eventName.trim().toLowerCase()
  if (event === 'refund') {
    return pickString(data, 'refundedAt', 'updatedAt')
  }
  if (event === 'chargeback') {
    return pickString(data, 'chargedbackAt', 'updatedAt')
  }
  if (event === 'subscription_canceled' || event === 'subscription_paused') {
    return pickString(data, 'subscription.canceledAt', 'canceledAt', 'updatedAt')
  }
  if (event === 'subscription_late' || event === 'subscription_renewal_refused') {
    return pickString(data, 'updatedAt')
  }
  if (event.startsWith('subscription_')) {
    // created / renewed / late_recovered: ocorrência do pagamento/atualização.
    return pickString(data, 'paidAt', 'updatedAt')
  }
  // purchase_approved (compra): ocorrência do pagamento; createdAt só aqui.
  return pickString(data, 'paidAt', 'updatedAt', 'createdAt', 'created_at')
}

/** Extrai os campos operacionais do pedido (para log, busca e processamento). */
export function extractCaktoEventInfo(eventName: string, data: unknown): CaktoEventInfo {
  const event = eventName.trim().toLowerCase()
  const classification = classifyCaktoEvent(event)
  const amountRaw = readPath(data, 'amount')
  return {
    event,
    action: classification.action,
    actionReason: classification.reason,
    orderId: pickString(data, 'id', 'order.id'),
    orderStatus: normalizeCaktoStatus(data),
    email: pickString(data, 'customer.email', 'customerEmail')?.toLowerCase() ?? null,
    customerName: pickString(data, 'customer.name'),
    productId: pickString(data, 'product.id'),
    productName: pickString(data, 'product.name'),
    offerId: pickString(data, 'offer.id'),
    amount: typeof amountRaw === 'number' && Number.isFinite(amountRaw) ? amountRaw : null,
    externalSubscriptionId: pickString(data, 'subscription.id'),
    currentPeriodEnd: pickString(data, 'subscription.next_payment_date', 'next_payment_date'),
    eventAt: resolveCaktoEventAt(event, data),
  }
}
