import bcrypt from 'bcrypt'
import tb_users from '../../../domains/schemas/tb_users.ts'
import tb_plans from '../../../domains/schemas/tb_plans.ts'
import tb_subscriptions from '../../../domains/schemas/tb_subscriptions.ts'
import {
  CAKTO_EVENT_STATUS,
  type CaktoEventStatus,
  type ICaktoEvent,
} from '../../../domains/schemas/tb_caktoEvents.ts'
import { env } from '../../../config/env.ts'
import { normalizePlanCode, planLabel } from '../../../constants/planAccess.ts'
import { sendAccessCredentialsEmail, notifyAdmin } from '../../../helpers/email.ts'
import { generatePassword } from '../../../helpers/password.ts'
import { isAdminEmail } from '../../users/adminEmails.ts'
import CaktoEventRepository from './caktoEventRepository.ts'
import CaktoMappingRepository from './caktoMappingRepository.ts'
import {
  isAllowedCaktoPlanCode,
  normalizeCaktoPlanCode,
  resolveCaktoPlan,
} from './caktoPlanResolver.ts'
import {
  classifyCaktoEvent,
  parseCaktoDate,
  pickString,
  resolveCaktoEventAt,
} from './caktoPayload.ts'

// ============================================================================
// Processador dos eventos do webhook Cakto (docs/INTEGRACAO_CAKTO.md).
//
//   • Fila FIFO em memória + claim atômico no banco (`processingAt`)
//   • ATIVAÇÃO/RENOVAÇÃO: plano vem SEMPRE do mapeamento local
//     (`tb_caktoMappings`, oferta > produto; só criador/pro/agencia); sem
//     mapeamento → FAILED `unmapped-product` (nada concedido, reprocessável)
//   • Auto-provisiona comprador sem conta (senha forte aleatória + e-mail)
//   • CANCELAMENTO mantém o plano até o fim do período; INADIMPLÊNCIA marca
//     `past_due` sem revogar; ESTORNO/CHARGEBACK revoga para `free`
//     preservando `manualAccess=true`; admin nunca é alterado
//   • Ordenação por `eventAt`/`lastEventAt` evita aplicar evento atrasado
// ============================================================================

type TerminalStatus = Exclude<CaktoEventStatus, 'RECEIVED'>

interface Outcome {
  status: TerminalStatus
  reason?: string | null | undefined
  planCode?: string | null | undefined
}

export interface CaktoProcessResult {
  claimed: boolean
  event: ICaktoEvent | null
}

const PLAN_RANK: Record<string, number> = { free: 0, criador: 1, pro: 2, agencia: 3 }

function classifyPlanChange(previous: string, next: string): string | null {
  const prev = PLAN_RANK[normalizePlanCode(previous)] ?? 0
  const nxt = PLAN_RANK[normalizePlanCode(next)] ?? 0
  if (prev === nxt) return null
  return nxt > prev ? 'Upgrade de plano' : 'Downgrade de plano'
}

function addMonth(date: Date): Date {
  const next = new Date(date)
  next.setUTCMonth(next.getUTCMonth() + 1)
  return next
}

function eventTimeFor(eventName: string, payload: Record<string, unknown>, now: Date): Date {
  const raw = resolveCaktoEventAt(eventName, payload)
  const parsed = raw ? parseCaktoDate({ value: raw }, 'value') : null
  if (!parsed) return now
  // Relógio do provedor adiantado não pode bloquear eventos futuros.
  return parsed.getTime() > now.getTime() ? now : parsed
}

async function planIsActivePaid(planCode: string): Promise<boolean> {
  if (!isAllowedCaktoPlanCode(planCode)) return false
  const planDoc = await tb_plans.findOne({ code: planCode, active: true }).lean()
  return Boolean(planDoc)
}

/** Cria a conta do comprador já com o plano pago e dispara o e-mail de acesso. */
async function createUserFromPurchase(input: {
  email: string
  name: string
  plan: string
}): Promise<Record<string, unknown>> {
  if (!isAllowedCaktoPlanCode(input.plan)) {
    throw new Error('O webhook Cakto só concede os planos pagos criador, pro ou agencia.')
  }
  const plan = normalizeCaktoPlanCode(input.plan)
  const provisionalPassword = generatePassword(14)
  const passwordHash = await bcrypt.hash(provisionalPassword, 10)
  const name = input.name || input.email.split('@')[0] || 'Cliente Comentou'

  const created = await tb_users.create({
    name,
    email: input.email,
    passwordHash,
    type: isAdminEmail(input.email) ? 'admin' : 'user',
    plan,
    status: 'active',
    emailVerified: true,
    manualAccess: false,
    planSource: 'webhook',
    planUpdatedAt: new Date(),
  })

  const user = created.toObject() as unknown as Record<string, unknown>

  // Envia as credenciais (e-mail + senha provisória) para o comprador.
  // Não bloqueia o processamento: falha no envio não desfaz a conta.
  const credentialsPlanLabel = planLabel(plan)
  void sendAccessCredentialsEmail(
    input.email,
    name,
    provisionalPassword,
    `${env.APP_URL.replace(/\/$/, '')}/login`,
    credentialsPlanLabel,
  )
    .then((result) => {
      console.log(
        `[Cakto] e-mail de credenciais ${result.delivered ? 'enviado' : 'NÃO entregue'} para ${input.email}`,
      )
    })
    .catch((error: unknown) => {
      console.error('[Cakto] falha ao enviar e-mail de credenciais:', error)
    })

  notifyAdmin('Nova assinatura Cakto — conta criada automaticamente', [
    ['Nome', name],
    ['E-mail', input.email],
    ['Plano', planLabel(plan)],
    ['Origem', 'webhook Cakto (compra sem conta)'],
  ])

  return user
}

export default class CaktoProcessor {
  private static readonly queue: string[] = []
  private static readonly pending = new Set<string>()
  private static readonly idleWaiters: Array<() => void> = []
  private static processing = false

  /** Enfileira para processamento assíncrono em background (FIFO, 1 por vez). */
  static enqueue(caktoEventId: string): void {
    if (!caktoEventId || this.pending.has(caktoEventId)) return
    this.pending.add(caktoEventId)
    this.queue.push(caktoEventId)
    void this.drain()
  }

  static enqueueMany(ids: string[]): void {
    for (const id of ids) this.enqueue(id)
  }

  static async whenIdle(): Promise<void> {
    if (!this.processing && this.queue.length === 0) return
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve))
  }

  /** Recoloca na fila eventos RECEIVED ainda pendentes (boot/manutenção). */
  static async sweep(limit = 100): Promise<number> {
    const ids = await CaktoEventRepository.listPendingIds(limit)
    this.enqueueMany(ids)
    return ids.length
  }

  /**
   * Processa síncronamente eventos RECEIVED pendentes — usado pelo endpoint
   * admin de serverless (onde o processo pode congelar após a resposta).
   */
  static async processPending(limit = 100): Promise<{ found: number; processed: number }> {
    const ids = await CaktoEventRepository.listPendingIds(limit)
    let processed = 0
    for (const id of ids) {
      const result = await this.processById(id)
      if (result.claimed) processed += 1
    }
    return { found: ids.length, processed }
  }

  private static async drain(): Promise<void> {
    if (this.processing) return
    this.processing = true
    try {
      while (this.queue.length > 0) {
        const id = this.queue.shift()
        if (!id) continue
        try {
          await this.processById(id)
        } catch (error) {
          console.error(
            `[Cakto] falha no evento ${id}:`,
            error instanceof Error ? error.message : String(error),
          )
        } finally {
          this.pending.delete(id)
        }
      }
    } finally {
      this.processing = false
      while (this.idleWaiters.length > 0) this.idleWaiters.shift()?.()
    }
  }

  /**
   * Claim atômico + processamento de UM evento. Idempotente: se outro
   * worker/retry já processou (ou está processando), retorna `claimed: false`.
   */
  static async processById(caktoEventId: string): Promise<CaktoProcessResult> {
    const claimed = await CaktoEventRepository.claimForProcessing(caktoEventId)
    if (!claimed) {
      return { claimed: false, event: await CaktoEventRepository.getById(caktoEventId) }
    }

    try {
      const outcome = await this.handleEvent(claimed)
      const updated = await CaktoEventRepository.markResult(caktoEventId, {
        status: outcome.status,
        lastError: outcome.reason ?? null,
        ...(outcome.planCode !== undefined ? { planCode: outcome.planCode } : {}),
      })
      console.log(
        `[Cakto] ${claimed.event} · pedido=${claimed.orderId ?? '-'} → ${outcome.status}` +
          `${outcome.reason ? ` (${outcome.reason})` : ''}`,
      )
      return { claimed: true, event: updated ?? (await CaktoEventRepository.getById(caktoEventId)) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[Cakto] evento ${claimed.event} falhou:`, message)
      const updated = await CaktoEventRepository.markResult(caktoEventId, {
        status: CAKTO_EVENT_STATUS.FAILED,
        lastError: message.slice(0, 500),
      })
      return { claimed: true, event: updated ?? (await CaktoEventRepository.getById(caktoEventId)) }
    }
  }

  private static async handleEvent(eventDoc: ICaktoEvent): Promise<Outcome> {
    const payload = eventDoc.payload ?? {}
    const eventName = String(eventDoc.event || '').toLowerCase()
    const classification = classifyCaktoEvent(eventName)

    // 1) Eventos sem efeito no domínio (checkout abandonado, pix gerado, ...).
    if (classification.action === 'ignore') {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: classification.reason ?? 'not-actionable' }
    }

    const now = new Date()
    const eventTime = eventTimeFor(eventName, payload, now)
    const email =
      (pickString(payload, 'customer.email', 'customerEmail') ?? eventDoc.email ?? '')
        .trim()
        .toLowerCase() || null

    if (classification.action === 'activate') {
      return this.handleActivation(eventDoc, payload, email, eventTime, now, eventName)
    }

    if (classification.action === 'cancel') {
      return this.handleCancel(eventDoc, payload, email, eventTime, now, eventName)
    }

    if (classification.action === 'past_due') {
      return this.handlePastDue(eventDoc, payload, email, eventTime, now, eventName)
    }

    return this.handleRevocation(eventDoc, payload, email, eventTime, now, eventName)
  }

  private static async handleActivation(
    eventDoc: ICaktoEvent,
    payload: Record<string, unknown>,
    email: string | null,
    eventTime: Date,
    now: Date,
    eventName: string,
  ): Promise<Outcome> {
    // Plano vem SOMENTE do mapeamento local (oferta > produto). Fail-closed.
    const resolved = await resolveCaktoPlan(
      {
        productId: pickString(payload, 'product.id') ?? eventDoc.productId,
        offerId: pickString(payload, 'offer.id') ?? eventDoc.offerId,
      },
      {
        findActiveMapping: (kind, externalId) =>
          CaktoMappingRepository.findActiveMapping(kind, externalId),
      },
    )
    if (!resolved) {
      console.warn(
        `[Cakto] PRODUTO NÃO MAPEADO — nada liberado · pedido=${eventDoc.orderId ?? '-'} ` +
          `product=${eventDoc.productId ?? '-'} offer=${eventDoc.offerId ?? '-'}`,
      )
      notifyAdmin('Webhook Cakto: produto/oferta sem mapeamento', [
        ['Evento', eventName],
        ['Pedido', eventDoc.orderId ?? '—'],
        ['Produto (Cakto)', eventDoc.productId ?? '—'],
        ['Oferta (Cakto)', eventDoc.offerId ?? '—'],
        ['Ação', 'Mapeie produto/oferta → plano no painel e clique em Reprocessar.'],
      ])
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'unmapped-product', planCode: null }
    }

    const plan = normalizeCaktoPlanCode(resolved.planCode)
    if (!(await planIsActivePaid(plan))) {
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'plan-unavailable', planCode: plan }
    }
    if (!email) {
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'email-missing', planCode: plan }
    }

    let user = await tb_users.findOne({ email }).lean()
    if (!user) {
      try {
        const created = await createUserFromPurchase({
          email,
          name: pickString(payload, 'customer.name') ?? '',
          plan,
        })
        const createdId = String(created['id'] ?? '')
        user = createdId ? await tb_users.findOne({ id: createdId }).lean() : null
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error
        user = await tb_users.findOne({ email }).lean()
      }
    }
    if (!user) return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'user-unavailable', planCode: plan }

    const existing = await tb_subscriptions
      .findOne({ userId: user.id })
      .sort({ createdAt: -1 })
      .lean()

    // Ordenação: evento mais antigo que o último já aplicado não sobrescreve.
    if (existing?.lastEventAt && eventTime.getTime() < new Date(existing.lastEventAt).getTime()) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'stale-event', planCode: plan }
    }

    const start = parseCaktoDate(payload, 'subscription.start_date') ?? eventTime
    const end = parseCaktoDate(payload, 'subscription.next_payment_date', 'next_payment_date') ?? addMonth(start)
    const external = pickString(payload, 'subscription.id')

    if (existing) {
      await tb_subscriptions.updateOne(
        { id: existing.id },
        {
          $set: {
            provider: 'cakto',
            externalSubscriptionId: external ?? existing.externalSubscriptionId,
            planType: plan,
            status: 'active',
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
        provider: 'cakto',
        externalSubscriptionId: external,
        planType: plan,
        status: 'active',
        currentPeriodStart: start,
        currentPeriodEnd: end,
        cancelAtPeriodEnd: false,
        lastEventAt: eventTime,
      })
    }

    const isAdmin = user.type === 'admin'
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

    const previousPlan = normalizePlanCode(
      (existing?.planType as string | undefined) ?? (user.plan as string | undefined) ?? 'free',
    )
    if (isAdmin) {
      notifyAdmin('Assinatura Cakto registrada — admin não alterado', [
        ['Nome', String(user.name ?? '')],
        ['E-mail', String(user.email ?? '')],
        ['Plano do admin', planLabel(previousPlan)],
        ['Origem', `webhook cakto · evento ${eventName}`],
      ])
    } else {
      const change = classifyPlanChange(previousPlan, plan)
      const kind = change
        ? `${change} (webhook Cakto)`
        : previousPlan === 'free'
          ? 'Nova assinatura (webhook Cakto)'
          : 'Assinatura renovada/reativada (webhook Cakto)'
      notifyAdmin(kind, [
        ['Nome', String(user.name ?? '')],
        ['E-mail', String(user.email ?? '')],
        ['Plano anterior', planLabel(previousPlan)],
        ['Plano atual', planLabel(plan)],
        ['Status', 'active'],
        ['Origem', `webhook cakto · evento ${eventName}`],
      ])
    }

    return { status: CAKTO_EVENT_STATUS.PROCESSED, planCode: plan }
  }

  private static async handleCancel(
    _eventDoc: ICaktoEvent,
    _payload: Record<string, unknown>,
    email: string | null,
    eventTime: Date,
    now: Date,
    eventName: string,
  ): Promise<Outcome> {
    const user = email ? await tb_users.findOne({ email }).lean() : null
    if (!user) return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'user-not-found' }

    const existing = await tb_subscriptions
      .findOne({ userId: user.id })
      .sort({ createdAt: -1 })
      .lean()
    if (existing?.lastEventAt && eventTime.getTime() < new Date(existing.lastEventAt).getTime()) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'stale-event' }
    }

    if (existing) {
      await tb_subscriptions.updateOne(
        { id: existing.id },
        { $set: { status: 'canceled', cancelAtPeriodEnd: true, lastEventAt: eventTime } },
      )
    }

    // Mantém o plano até o fim do período pago; o vencimento derruba depois.
    if (user.type !== 'admin') {
      await tb_users.updateOne(
        { id: user.id },
        { $set: { planSource: 'webhook', planUpdatedAt: now } },
      )
    }

    notifyAdmin('Assinatura cancelada (webhook Cakto)', [
      ['Nome', String(user.name ?? '')],
      ['E-mail', String(user.email ?? '')],
      ['Plano', planLabel(String(user.plan ?? 'free'))],
      ['Observação', 'O plano permanece até o fim do período já pago.'],
      ['Origem', `webhook cakto · evento ${eventName}`],
    ])

    const existingPlan = existing?.planType ? normalizeCaktoPlanCode(String(existing.planType)) : null
    return {
      status: CAKTO_EVENT_STATUS.PROCESSED,
      planCode: existingPlan && isAllowedCaktoPlanCode(existingPlan) ? existingPlan : null,
    }
  }

  private static async handlePastDue(
    _eventDoc: ICaktoEvent,
    _payload: Record<string, unknown>,
    email: string | null,
    eventTime: Date,
    _now: Date,
    eventName: string,
  ): Promise<Outcome> {
    const user = email ? await tb_users.findOne({ email }).lean() : null
    if (!user) return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'user-not-found' }

    const existing = await tb_subscriptions
      .findOne({ userId: user.id })
      .sort({ createdAt: -1 })
      .lean()
    if (existing?.lastEventAt && eventTime.getTime() < new Date(existing.lastEventAt).getTime()) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'stale-event' }
    }
    if (!existing) return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'subscription-not-found' }

    // Inadimplência NÃO revoga na hora: marca past_due e mantém o plano.
    await tb_subscriptions.updateOne(
      { id: existing.id },
      { $set: { status: 'past_due', lastEventAt: eventTime } },
    )

    if (user.type !== 'admin') {
      notifyAdmin('Assinatura em atraso (webhook Cakto)', [
        ['Nome', String(user.name ?? '')],
        ['E-mail', String(user.email ?? '')],
        ['Plano', planLabel(String(user.plan ?? 'free'))],
        ['Observação', 'A inadimplência não revoga o acesso imediatamente.'],
        ['Origem', `webhook cakto · evento ${eventName}`],
      ])
    }

    const existingPlan = existing.planType ? normalizeCaktoPlanCode(String(existing.planType)) : null
    return {
      status: CAKTO_EVENT_STATUS.PROCESSED,
      planCode: existingPlan && isAllowedCaktoPlanCode(existingPlan) ? existingPlan : null,
    }
  }

  private static async handleRevocation(
    _eventDoc: ICaktoEvent,
    _payload: Record<string, unknown>,
    email: string | null,
    eventTime: Date,
    now: Date,
    eventName: string,
  ): Promise<Outcome> {
    const user = email ? await tb_users.findOne({ email }).lean() : null
    if (!user) return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'user-not-found' }

    const existing = await tb_subscriptions
      .findOne({ userId: user.id })
      .sort({ createdAt: -1 })
      .lean()
    if (existing?.lastEventAt && eventTime.getTime() < new Date(existing.lastEventAt).getTime()) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'stale-event' }
    }

    if (existing) {
      await tb_subscriptions.updateOne(
        { id: existing.id },
        { $set: { status: 'canceled', cancelAtPeriodEnd: false, lastEventAt: eventTime } },
      )
    }

    // Revogação (reembolso/chargeback): perde o acesso pago na hora, mas uma
    // liberação MANUAL do admin é preservada — o admin é a última palavra.
    if (user.type === 'admin') {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'admin-preserved' }
    }
    if (user.manualAccess === true) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'manual-access-preserved' }
    }

    const previousPlan = normalizePlanCode(String(user.plan ?? 'free'))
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

    notifyAdmin('Plano revogado — downgrade para Free (webhook Cakto)', [
      ['Nome', String(user.name ?? '')],
      ['E-mail', String(user.email ?? '')],
      ['Plano anterior', planLabel(previousPlan)],
      ['Plano atual', 'Free'],
      ['Motivo', eventName],
      ['Origem', 'webhook cakto'],
    ])

    return { status: CAKTO_EVENT_STATUS.PROCESSED }
  }
}
