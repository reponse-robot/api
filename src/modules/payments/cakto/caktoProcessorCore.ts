import {
  CAKTO_EVENT_STATUS,
  type CaktoEventStatus,
  type ICaktoEvent,
} from '../../../domains/schemas/tb_caktoEvents.ts'
import { normalizePlanCode, planLabel } from '../../../constants/planAccess.ts'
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
// Núcleo do processador Cakto (testável sem MongoDB via injeção de deps).
//
//   • Claim com token: o processador só aplica efeitos se ainda for dono do
//     claim (`ownsClaim`) e o resultado só é gravado filtrando pelo token.
//   • Lock por e-mail (`cakto:email:<email>`) serializa ativação/ciclo de vida
//     do mesmo comprador; lock ocupado → FAILED `user-lock-busy` (reprocessável).
//   • Eventos de ciclo de vida sem usuário/assinatura ainda provisionados →
//     FAILED reprocessável (nunca IGNORED terminal).
//   • `eventTime` só usa campos de OCORRÊNCIA; sem timestamp explícito cai em
//     `receivedAt`/agora e o teste de stale NÃO é aplicado.
//   • E-mail de credenciais é aguardado com timeout curto (não bloqueia
//     indefinidamente nem falha o processamento).
//   • Ao final da ativação, eventos de ciclo de vida pendentes do mesmo
//     e-mail/pedido são devolvidos em `followUpIds` para reenfileiramento.
// ============================================================================

export type TerminalStatus = Exclude<CaktoEventStatus, 'RECEIVED'>

export interface Outcome {
  status: TerminalStatus
  reason?: string | null | undefined
  planCode?: string | null | undefined
  followUpIds?: string[] | undefined
}

export interface CaktoClaimResultInput {
  status: TerminalStatus
  lastError: string | null
  planCode?: string | null | undefined
}

export interface CaktoProcessResult {
  claimed: boolean
  event: ICaktoEvent | null
  followUpIds?: string[] | undefined
}

export interface CaktoUserRecord {
  id: string
  name: string
  email: string
  type?: string | null
  plan?: string | null
  manualAccess?: boolean | null
  /** Fim da validade do Gift (se houver). */
  accessExpiresAt?: Date | string | null
}

export interface CaktoSubscriptionRecord {
  id: string
  userId: string
  planType: string
  status?: string | null
  currentPeriodEnd?: Date | string | null
  cancelAtPeriodEnd?: boolean | null
  lastEventAt?: Date | string | null
  externalSubscriptionId?: string | null
}

/** O usuário tinha acesso ativo imediatamente antes desta ativação? */
export function hadActiveAccessBeforePayment(
  user: CaktoUserRecord,
  subscription: CaktoSubscriptionRecord | null,
  now: Date,
): boolean {
  if (user.type === 'admin') return true
  if (user.manualAccess === true) {
    const giftEnd = user.accessExpiresAt ? new Date(user.accessExpiresAt) : null
    return giftEnd === null || Number.isNaN(giftEnd.getTime()) || giftEnd.getTime() > now.getTime()
  }
  if (!subscription) return false
  const periodEnd = subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : null
  const endMs = periodEnd && !Number.isNaN(periodEnd.getTime()) ? periodEnd.getTime() : null
  if (subscription.status === 'canceled') {
    return subscription.cancelAtPeriodEnd === true && endMs !== null && endMs > now.getTime()
  }
  if (!subscription.status || !['active', 'trialing', 'past_due'].includes(subscription.status)) {
    return false
  }
  const GRACE_MS = 24 * 60 * 60 * 1000
  return endMs !== null && endMs + GRACE_MS > now.getTime()
}

export interface CaktoCreatedUserResult {
  user: CaktoUserRecord
  /** Link com o código de validação enviado por e-mail (conta nasce pendente). */
  verificationUrl: string
}

export interface CaktoSubscriptionPatch {
  provider?: string
  externalSubscriptionId?: string | null
  planType?: string
  status?: string
  currentPeriodStart?: Date
  currentPeriodEnd?: Date
  cancelAtPeriodEnd?: boolean
  lastEventAt?: Date
}

export interface CaktoNewSubscription {
  userId: string
  provider: string
  externalSubscriptionId: string | null
  planType: string
  status: string
  currentPeriodStart: Date
  currentPeriodEnd: Date
  cancelAtPeriodEnd: boolean
  lastEventAt: Date
}

export interface CaktoProcessorDeps {
  events: {
    claimForProcessing(caktoEventId: string): Promise<ICaktoEvent | null>
    ownsClaim(caktoEventId: string, claimToken: string): Promise<boolean>
    markResult(
      caktoEventId: string,
      claimToken: string,
      input: CaktoClaimResultInput,
    ): Promise<ICaktoEvent | null>
    getById(caktoEventId: string): Promise<ICaktoEvent | null>
    listPendingIds(limit?: number): Promise<string[]>
    findPendingLifecycleEventIds(input: {
      email: string | null
      orderId: string | null
      excludeId: string
    }): Promise<string[]>
  }
  mappings: {
    findActiveMapping(
      kind: 'product' | 'offer',
      externalId: string,
    ): Promise<{ planCode: string } | null>
  }
  plans: {
    isActivePaid(planCode: string): Promise<boolean>
  }
  users: {
    findByEmail(email: string): Promise<CaktoUserRecord | null>
    findById(id: string): Promise<CaktoUserRecord | null>
    create(input: { email: string; name: string; plan: string }): Promise<CaktoCreatedUserResult>
    updatePlan(
      id: string,
      plan: string,
      now: Date,
      options?: { wasInactive?: boolean },
    ): Promise<void>
    updatePlanSource(id: string, now: Date): Promise<void>
    downgradeToFree(id: string, now: Date): Promise<void>
  }
  subscriptions: {
    findLatestByUserId(userId: string): Promise<CaktoSubscriptionRecord | null>
    updateById(id: string, patch: CaktoSubscriptionPatch): Promise<void>
    create(input: CaktoNewSubscription): Promise<void>
  }
  locks: {
    acquire(key: string): Promise<{ release: () => Promise<void> } | null>
  }
  email: {
    sendVerification(input: {
      email: string
      name: string
      verificationUrl: string
    }): Promise<{ delivered: boolean }>
    timeoutMs?: number
  }
  appLoginUrl: string
  notify: (kind: string, fields: Array<[string, string]>) => void
  logger?: {
    log: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error: (...args: unknown[]) => void
  }
  now?: () => Date
}

export class ClaimLostError extends Error {
  constructor() {
    super('claim-lost')
    this.name = 'ClaimLostError'
  }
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

/**
 * Timestamp de ocorrência do evento (função pura/testável):
 * - usa SOMENTE campos de ocorrência via `resolveCaktoEventAt`;
 * - sem campo de ocorrência → cai em `receivedAt`/agora com `hasExplicit=false`
 *   (o teste de stale não deve ser aplicado nesse caso).
 */
export function resolveCaktoEventTime(
  eventName: string,
  payload: Record<string, unknown>,
  receivedAt: Date | string | null | undefined,
  now: Date,
): { eventTime: Date; hasExplicitEventTime: boolean } {
  const raw = resolveCaktoEventAt(eventName, payload)
  const parsed = raw ? parseCaktoDate({ value: raw }, 'value') : null
  if (parsed) {
    // Relógio do provedor adiantado não pode bloquear eventos futuros.
    return {
      eventTime: parsed.getTime() > now.getTime() ? now : parsed,
      hasExplicitEventTime: true,
    }
  }
  const received = receivedAt ? new Date(receivedAt) : null
  const fallback = received && !Number.isNaN(received.getTime()) ? received : now
  return {
    eventTime: fallback.getTime() > now.getTime() ? now : fallback,
    hasExplicitEventTime: false,
  }
}

/** Só considera stale quando há timestamp de ocorrência explícito. */
export function isExplicitStaleEvent(
  existing: CaktoSubscriptionRecord | null,
  eventTime: Date,
  hasExplicitEventTime: boolean,
): boolean {
  if (!hasExplicitEventTime) return false
  if (!existing?.lastEventAt) return false
  return eventTime.getTime() < new Date(existing.lastEventAt).getTime()
}

export class CaktoProcessorCore {
  private readonly deps: CaktoProcessorDeps

  constructor(deps: CaktoProcessorDeps) {
    this.deps = deps
  }

  private log(...args: unknown[]): void {
    if (this.deps.logger) this.deps.logger.log(...args)
    else console.log(...args)
  }

  private warn(...args: unknown[]): void {
    if (this.deps.logger) this.deps.logger.warn(...args)
    else console.warn(...args)
  }

  private error(...args: unknown[]): void {
    if (this.deps.logger) this.deps.logger.error(...args)
    else console.error(...args)
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date()
  }

  private async assertClaimOwner(eventDoc: ICaktoEvent): Promise<string> {
    const token = eventDoc.claimToken ?? ''
    if (!token) throw new ClaimLostError()
    const owned = await this.deps.events.ownsClaim(eventDoc.caktoEventId, token)
    if (!owned) throw new ClaimLostError()
    return token
  }

  private async sendVerificationSafely(input: {
    email: string
    name: string
    verificationUrl: string
  }): Promise<void> {
    const timeoutMs = Math.max(1, this.deps.email.timeoutMs ?? 4_000)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const sendPromise = Promise.resolve()
        .then(() => this.deps.email.sendVerification(input))
        .then((result) => ({ kind: 'sent' as const, delivered: result.delivered }))
        .catch((error: unknown) => ({
          kind: 'error' as const,
          message: error instanceof Error ? error.message : String(error),
        }))
      const timeoutPromise = new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
      })
      const result = await Promise.race([sendPromise, timeoutPromise])
      if (timer) clearTimeout(timer)
      if (result.kind === 'sent') {
        this.log(
          `[Cakto] e-mail de validação ${result.delivered ? 'enviado' : 'NÃO entregue'} para ${input.email}`,
        )
      } else if (result.kind === 'timeout') {
        this.warn(
          `[Cakto] e-mail de validação excedeu ${timeoutMs}ms para ${input.email}; seguindo sem bloquear`,
        )
      } else {
        this.warn(`[Cakto] falha ao enviar e-mail de validação para ${input.email}: ${result.message}`)
      }
    } catch (error) {
      if (timer) clearTimeout(timer)
      this.warn(
        `[Cakto] falha ao enviar e-mail de validação: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  /**
   * Claim + processamento de UM evento. Idempotente: se outro worker/retry já
   * processou, está processando ou tomou o claim, retorna `claimed: false`.
   */
  async processById(caktoEventId: string): Promise<CaktoProcessResult> {
    const claimed = await this.deps.events.claimForProcessing(caktoEventId)
    if (!claimed) {
      return { claimed: false, event: await this.deps.events.getById(caktoEventId) }
    }

    const token = claimed.claimToken ?? ''
    if (!token) {
      this.warn(`[Cakto] evento ${claimed.event} sem claimToken; no-op`)
      return { claimed: false, event: await this.deps.events.getById(caktoEventId) }
    }

    try {
      const outcome = await this.handleEvent(claimed)
      const updated = await this.deps.events.markResult(caktoEventId, token, {
        status: outcome.status,
        lastError: outcome.reason ?? null,
        ...(outcome.planCode !== undefined ? { planCode: outcome.planCode } : {}),
      })
      if (!updated) {
        this.warn(
          `[Cakto] claim perdido ao gravar resultado de ${claimed.event} (pedido=${claimed.orderId ?? '-'}); no-op`,
        )
        return { claimed: false, event: await this.deps.events.getById(caktoEventId) }
      }
      this.log(
        `[Cakto] ${claimed.event} · pedido=${claimed.orderId ?? '-'} → ${outcome.status}` +
          `${outcome.reason ? ` (${outcome.reason})` : ''}`,
      )
      return {
        claimed: true,
        event: updated,
        ...(outcome.followUpIds?.length ? { followUpIds: outcome.followUpIds } : {}),
      }
    } catch (error) {
      if (error instanceof ClaimLostError) {
        this.warn(`[Cakto] claim perdido durante ${claimed.event} (pedido=${claimed.orderId ?? '-'}); no-op`)
        return { claimed: false, event: await this.deps.events.getById(caktoEventId) }
      }
      const message = error instanceof Error ? error.message : String(error)
      this.error(`[Cakto] evento ${claimed.event} falhou:`, message)
      const updated = await this.deps.events.markResult(caktoEventId, token, {
        status: CAKTO_EVENT_STATUS.FAILED,
        lastError: message.slice(0, 500),
      })
      if (!updated) {
        this.warn(
          `[Cakto] claim perdido ao gravar falha de ${claimed.event} (pedido=${claimed.orderId ?? '-'}); no-op`,
        )
        return { claimed: false, event: await this.deps.events.getById(caktoEventId) }
      }
      return { claimed: true, event: updated }
    }
  }

  private async handleEvent(eventDoc: ICaktoEvent): Promise<Outcome> {
    const payload = eventDoc.payload ?? {}
    const eventName = String(eventDoc.event || '').toLowerCase()
    const classification = classifyCaktoEvent(eventName)

    // 1) Eventos sem efeito no domínio (checkout abandonado, pix gerado, ...).
    if (classification.action === 'ignore') {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: classification.reason ?? 'not-actionable' }
    }

    const now = this.now()
    const { eventTime, hasExplicitEventTime } = resolveCaktoEventTime(
      eventName,
      payload,
      eventDoc.receivedAt,
      now,
    )
    const email =
      (pickString(payload, 'customer.email', 'customerEmail') ?? eventDoc.email ?? '')
        .trim()
        .toLowerCase() || null
    if (!email) {
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'email-missing' }
    }

    // Serializa ativação/ciclo de vida do mesmo comprador (inclusive antes de
    // a conta existir): duas ativações concorrentes não duplicam assinatura e
    // revogação/cancelamento não correm contra o provisionamento.
    const lock = await this.deps.locks.acquire(`cakto:email:${email}`)
    if (!lock) {
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'user-lock-busy' }
    }

    try {
      // Confere posse do claim DEPOIS de obter o lock, antes de qualquer efeito.
      await this.assertClaimOwner(eventDoc)

      if (classification.action === 'activate') {
        return await this.handleActivation(
          eventDoc,
          payload,
          email,
          eventTime,
          hasExplicitEventTime,
          now,
          eventName,
        )
      }
      if (classification.action === 'cancel') {
        return await this.handleCancel(eventDoc, email, eventTime, hasExplicitEventTime, now, eventName)
      }
      if (classification.action === 'past_due') {
        return await this.handlePastDue(eventDoc, email, eventTime, hasExplicitEventTime, now, eventName)
      }
      return await this.handleRevocation(eventDoc, email, eventTime, hasExplicitEventTime, now, eventName)
    } finally {
      await lock.release()
    }
  }

  private async handleActivation(
    eventDoc: ICaktoEvent,
    payload: Record<string, unknown>,
    email: string,
    eventTime: Date,
    hasExplicitEventTime: boolean,
    now: Date,
    eventName: string,
  ): Promise<Outcome> {
    // Plano vem SOMENTE do mapeamento local (oferta > produto). Fail-closed.
    const resolved = await resolveCaktoPlan(
      {
        productId: pickString(payload, 'product.id') ?? eventDoc.productId,
        offerId: pickString(payload, 'offer.id') ?? eventDoc.offerId,
      },
      { findActiveMapping: (kind, externalId) => this.deps.mappings.findActiveMapping(kind, externalId) },
    )
    if (!resolved) {
      this.warn(
        `[Cakto] PRODUTO NÃO MAPEADO — nada liberado · pedido=${eventDoc.orderId ?? '-'} ` +
          `product=${eventDoc.productId ?? '-'} offer=${eventDoc.offerId ?? '-'}`,
      )
      this.deps.notify('Webhook Cakto: produto/oferta sem mapeamento', [
        ['Evento', eventName],
        ['Pedido', eventDoc.orderId ?? '—'],
        ['Produto (Cakto)', eventDoc.productId ?? '—'],
        ['Oferta (Cakto)', eventDoc.offerId ?? '—'],
        ['Ação', 'Mapeie produto/oferta → plano no painel e clique em Reprocessar.'],
      ])
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'unmapped-product', planCode: null }
    }

    const plan = normalizeCaktoPlanCode(resolved.planCode)
    if (!isAllowedCaktoPlanCode(plan) || !(await this.deps.plans.isActivePaid(plan))) {
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'plan-unavailable', planCode: plan }
    }

    let user = await this.deps.users.findByEmail(email)
    let created: CaktoCreatedUserResult | null = null
    if (!user) {
      try {
        created = await this.deps.users.create({
          email,
          name: pickString(payload, 'customer.name') ?? '',
          plan,
        })
        user = created.user
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error
        user = await this.deps.users.findByEmail(email)
      }
    }
    if (!user) {
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'user-unavailable', planCode: plan }
    }

    const existing = await this.deps.subscriptions.findLatestByUserId(user.id)
    if (isExplicitStaleEvent(existing, eventTime, hasExplicitEventTime)) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'stale-event', planCode: plan }
    }
    // Pagamento de quem estava sem acesso: ao ativar o plano, as automações
    // continuam desligadas (o usuário precisa religá-las manualmente). Em
    // renovação de quem já estava ativo, elas permanecem como estão.
    const wasInactive = !hadActiveAccessBeforePayment(user, existing, now)

    const start = parseCaktoDate(payload, 'subscription.start_date') ?? eventTime
    const end = parseCaktoDate(payload, 'subscription.next_payment_date', 'next_payment_date') ?? addMonth(start)
    const external = pickString(payload, 'subscription.id')

    if (existing) {
      await this.deps.subscriptions.updateById(existing.id, {
        provider: 'cakto',
        externalSubscriptionId: external ?? existing.externalSubscriptionId ?? null,
        planType: plan,
        status: 'active',
        currentPeriodStart: start,
        currentPeriodEnd: end,
        cancelAtPeriodEnd: false,
        lastEventAt: eventTime,
      })
    } else {
      await this.deps.subscriptions.create({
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
      await this.deps.users.updatePlan(user.id, plan, now, { wasInactive })
    }

    if (created) {
      // Conta criada pelo webhook nasce pendente de validação de e-mail: envia
      // o link/código de ativação. A senha é gerada e enviada por e-mail quando
      // o usuário validar o e-mail (POST /auth/verify-email).
      await this.sendVerificationSafely({
        email,
        name: user.name || created.user.name || email.split('@')[0] || 'Cliente DMGo',
        verificationUrl: created.verificationUrl,
      })
      this.deps.notify('Nova assinatura Cakto — conta aguardando validação de e-mail', [
        ['Nome', user.name || created.user.name || email],
        ['E-mail', email],
        ['Plano', planLabel(plan)],
        ['Origem', 'webhook Cakto (compra sem conta)'],
        ['Próximo passo', 'Usuário valida o e-mail e recebe a senha por e-mail'],
      ])
    }

    const previousPlan = normalizePlanCode(
      (existing?.planType as string | undefined) ?? (user.plan as string | undefined) ?? 'free',
    )
    if (isAdmin) {
      this.deps.notify('Assinatura Cakto registrada — admin não alterado', [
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
      this.deps.notify(kind, [
        ['Nome', String(user.name ?? '')],
        ['E-mail', String(user.email ?? '')],
        ['Plano anterior', planLabel(previousPlan)],
        ['Plano atual', planLabel(plan)],
        ['Status', 'active'],
        ['Origem', `webhook cakto · evento ${eventName}`],
      ])
    }

    // Reconciliação fora de ordem: se cancelamento/inadimplência/revogação
    // desse e-mail/pedido já chegou (e falhou por falta de conta/assinatura),
    // devolve os IDs para reenfileiramento após a ativação.
    let followUpIds: string[] = []
    try {
      followUpIds = await this.deps.events.findPendingLifecycleEventIds({
        email,
        orderId: pickString(payload, 'id') ?? eventDoc.orderId,
        excludeId: eventDoc.caktoEventId,
      })
    } catch (error) {
      this.warn(
        `[Cakto] falha ao buscar eventos de ciclo de vida pendentes: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }

    return {
      status: CAKTO_EVENT_STATUS.PROCESSED,
      planCode: plan,
      ...(followUpIds.length > 0 ? { followUpIds } : {}),
    }
  }

  private async handleCancel(
    _eventDoc: ICaktoEvent,
    email: string,
    eventTime: Date,
    hasExplicitEventTime: boolean,
    now: Date,
    eventName: string,
  ): Promise<Outcome> {
    const user = await this.deps.users.findByEmail(email)
    if (!user) return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'user-not-found' }

    const existing = await this.deps.subscriptions.findLatestByUserId(user.id)
    if (isExplicitStaleEvent(existing, eventTime, hasExplicitEventTime)) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'stale-event' }
    }
    if (!existing) return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'subscription-not-found' }

    await this.deps.subscriptions.updateById(existing.id, {
      status: 'canceled',
      cancelAtPeriodEnd: true,
      lastEventAt: eventTime,
    })

    // Mantém o plano até o fim do período pago; o vencimento derruba depois.
    if (user.type !== 'admin') {
      await this.deps.users.updatePlanSource(user.id, now)
    }

    this.deps.notify('Assinatura cancelada (webhook Cakto)', [
      ['Nome', String(user.name ?? '')],
      ['E-mail', String(user.email ?? '')],
      ['Plano', planLabel(String(user.plan ?? 'free'))],
      ['Observação', 'O plano permanece até o fim do período já pago.'],
      ['Origem', `webhook cakto · evento ${eventName}`],
    ])

    const planCode = existing.planType ? normalizeCaktoPlanCode(existing.planType) : null
    return {
      status: CAKTO_EVENT_STATUS.PROCESSED,
      planCode: planCode && isAllowedCaktoPlanCode(planCode) ? planCode : null,
    }
  }

  private async handlePastDue(
    _eventDoc: ICaktoEvent,
    email: string,
    eventTime: Date,
    hasExplicitEventTime: boolean,
    _now: Date,
    eventName: string,
  ): Promise<Outcome> {
    const user = await this.deps.users.findByEmail(email)
    if (!user) return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'user-not-found' }

    const existing = await this.deps.subscriptions.findLatestByUserId(user.id)
    if (isExplicitStaleEvent(existing, eventTime, hasExplicitEventTime)) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'stale-event' }
    }
    if (!existing) {
      return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'subscription-not-found' }
    }

    // Inadimplência NÃO revoga na hora: marca past_due e mantém o plano.
    await this.deps.subscriptions.updateById(existing.id, {
      status: 'past_due',
      lastEventAt: eventTime,
    })

    if (user.type !== 'admin') {
      this.deps.notify('Assinatura em atraso (webhook Cakto)', [
        ['Nome', String(user.name ?? '')],
        ['E-mail', String(user.email ?? '')],
        ['Plano', planLabel(String(user.plan ?? 'free'))],
        ['Observação', 'A inadimplência não revoga o acesso imediatamente.'],
        ['Origem', `webhook cakto · evento ${eventName}`],
      ])
    }

    const planCode = existing.planType ? normalizeCaktoPlanCode(existing.planType) : null
    return {
      status: CAKTO_EVENT_STATUS.PROCESSED,
      planCode: planCode && isAllowedCaktoPlanCode(planCode) ? planCode : null,
    }
  }

  private async handleRevocation(
    _eventDoc: ICaktoEvent,
    email: string,
    eventTime: Date,
    hasExplicitEventTime: boolean,
    now: Date,
    eventName: string,
  ): Promise<Outcome> {
    const user = await this.deps.users.findByEmail(email)
    if (!user) return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'user-not-found' }

    const existing = await this.deps.subscriptions.findLatestByUserId(user.id)
    if (isExplicitStaleEvent(existing, eventTime, hasExplicitEventTime)) {
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'stale-event' }
    }

    const cancelSubscription = async (): Promise<void> => {
      if (!existing) return
      await this.deps.subscriptions.updateById(existing.id, {
        status: 'canceled',
        cancelAtPeriodEnd: false,
        lastEventAt: eventTime,
      })
    }

    // Liberação MANUAL do admin e admins são preservados (admin é a última palavra).
    if (user.type === 'admin') {
      await cancelSubscription()
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'admin-preserved' }
    }
    if (user.manualAccess === true) {
      await cancelSubscription()
      return { status: CAKTO_EVENT_STATUS.IGNORED, reason: 'manual-access-preserved' }
    }

    // Sem assinatura ainda provisionada (ex.: estorno chegou antes da
    // ativação): FAILED reprocessável para não perder a revogação.
    if (!existing) return { status: CAKTO_EVENT_STATUS.FAILED, reason: 'subscription-not-found' }

    await cancelSubscription()

    const previousPlan = normalizePlanCode(String(user.plan ?? 'free'))
    await this.deps.users.downgradeToFree(user.id, now)

    this.deps.notify('Acesso revogado — conta volta para "sem plano" (webhook Cakto)', [
      ['Nome', String(user.name ?? '')],
      ['E-mail', String(user.email ?? '')],
      ['Plano anterior', planLabel(previousPlan)],
      ['Plano atual', 'Sem plano (sem acesso)'],
      ['Motivo', eventName],
      ['Origem', 'webhook cakto'],
    ])

    return { status: CAKTO_EVENT_STATUS.PROCESSED }
  }
}
