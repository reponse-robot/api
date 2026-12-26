import test from 'node:test'
import assert from 'node:assert/strict'

process.env['ENVIRONMENT'] = 'DEVELOP'

type CoreModule = typeof import('../src/modules/payments/cakto/caktoProcessorCore.ts')
let coreModulePromise: Promise<CoreModule> | null = null
function loadCoreModule(): Promise<CoreModule> {
  coreModulePromise ??= import('../src/modules/payments/cakto/caktoProcessorCore.ts')
  return coreModulePromise
}

type EventDoc = Awaited<ReturnType<CoreModule['CaktoProcessorDeps']['events']['getById']>> & object
type UserRecord = import('../src/modules/payments/cakto/caktoProcessorCore.ts').CaktoUserRecord
type SubRecord = import('../src/modules/payments/cakto/caktoProcessorCore.ts').CaktoSubscriptionRecord
type ProcessorDeps = import('../src/modules/payments/cakto/caktoProcessorCore.ts').CaktoProcessorDeps

function makeEvent(
  id: string,
  event: string,
  payload: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): NonNullable<EventDoc> {
  const emailRaw = (payload['customer'] as Record<string, unknown> | undefined)?.['email']
  const productId = (payload['product'] as Record<string, unknown> | undefined)?.['id']
  const offerId = (payload['offer'] as Record<string, unknown> | undefined)?.['id']
  return {
    caktoEventId: id,
    providerEventKey: `${event}:${id}`,
    event,
    orderId: (payload['id'] as string | undefined) ?? null,
    orderStatus: (payload['status'] as string | undefined) ?? null,
    email: typeof emailRaw === 'string' ? emailRaw.toLowerCase() : null,
    productId: typeof productId === 'string' ? productId : null,
    productName: null,
    offerId: typeof offerId === 'string' ? offerId : null,
    amount: null,
    planCode: null,
    status: 'RECEIVED',
    attempts: 0,
    lastError: null,
    payload,
    processingAt: null,
    claimToken: null,
    receivedAt: new Date(),
    processedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as unknown as NonNullable<EventDoc>
}

class MemoryHarness {
  events = new Map<string, Record<string, unknown>>()
  mappings = new Map<string, string>()
  activePlans = new Set(['criador', 'pro', 'agencia'])
  usersByEmail = new Map<string, UserRecord>()
  usersById = new Map<string, UserRecord>()
  subscriptions = new Map<string, SubRecord & Record<string, unknown>>()
  emails: Array<{ email: string; name: string; verificationUrl: string }> = []
  notifications: Array<{ kind: string; fields: Array<[string, string]> }> = []
  logs: string[] = []
  calls: Record<string, number> = {}
  updatePlanOptions: Array<{ id: string; wasInactive?: boolean }> = []
  lockedKeys = new Set<string>()
  failLockAcquire = false
  emailBehavior: 'resolve' | 'reject' | 'hang' = 'resolve'
  emailTimeoutMs = 60
  emailDelivered = true
  lifecyclePending: string[] = []
  ownsClaimOverride: ((id: string, token: string) => boolean | undefined) | null = null
  beforeMark: ((id: string) => void) | null = null
  private claimSeq = 0
  private userSeq = 0
  private subSeq = 0

  bump(name: string): void {
    this.calls[name] = (this.calls[name] ?? 0) + 1
  }

  addEvent(id: string, event: string, payload: Record<string, unknown>, overrides: Record<string, unknown> = {}): string {
    this.events.set(id, makeEvent(id, event, payload, overrides) as unknown as Record<string, unknown>)
    return id
  }

  seedUser(input: Partial<UserRecord> & { id: string; email: string; name?: string }): UserRecord {
    const user: UserRecord = {
      id: input.id,
      name: input.name ?? 'Cliente',
      email: input.email.toLowerCase(),
      type: input.type ?? 'user',
      plan: input.plan ?? 'free',
      manualAccess: input.manualAccess ?? false,
    }
    this.usersByEmail.set(user.email, user)
    this.usersById.set(user.id, user)
    return user
  }

  seedSubscription(input: {
    id?: string
    userId: string
    planType: string
    status?: string
    currentPeriodEnd?: Date | null
    cancelAtPeriodEnd?: boolean
    lastEventAt?: Date | null
    externalSubscriptionId?: string | null
  }): SubRecord {
    const id = input.id ?? `sub-${++this.subSeq}`
    const sub = {
      id,
      userId: input.userId,
      planType: input.planType,
      status: input.status ?? 'active',
      currentPeriodEnd: input.currentPeriodEnd ?? null,
      lastEventAt: input.lastEventAt ?? null,
      externalSubscriptionId: input.externalSubscriptionId ?? null,
      cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? false,
    }
    this.subscriptions.set(id, sub)
    return sub
  }

  mapping(kind: 'product' | 'offer', externalId: string, planCode: string): void {
    this.mappings.set(`${kind}:${externalId}`, planCode)
  }

  private getEvent(id: string): Record<string, unknown> | null {
    return this.events.get(id) ?? null
  }

  deps(): ProcessorDeps {
    return {
      events: {
        claimForProcessing: async (id) => {
          this.bump('events.claim')
          const doc = this.getEvent(id)
          if (!doc) return null
          const status = String(doc['status'])
          if (status !== 'RECEIVED' && status !== 'FAILED') return null
          const now = Date.now()
          const processingAt = doc['processingAt'] instanceof Date ? (doc['processingAt'] as Date) : null
          if (processingAt && processingAt.getTime() >= now - 60_000) return null
          const claimToken = `token-${++this.claimSeq}`
          const claimed = {
            ...doc,
            processingAt: new Date(now),
            claimToken,
            attempts: Number(doc['attempts'] ?? 0) + 1,
          }
          this.events.set(id, claimed)
          return claimed as unknown as NonNullable<EventDoc>
        },
        ownsClaim: async (id, token) => {
          if (this.ownsClaimOverride) {
            const override = this.ownsClaimOverride(id, token)
            if (override !== undefined) return override
          }
          const doc = this.getEvent(id)
          if (!doc) return false
          const status = String(doc['status'])
          if (status !== 'RECEIVED' && status !== 'FAILED') return false
          if (doc['claimToken'] !== token) return false
          const processingAt = doc['processingAt'] instanceof Date ? (doc['processingAt'] as Date) : null
          return Boolean(processingAt && processingAt.getTime() >= Date.now() - 60_000)
        },
        markResult: async (id, token, input) => {
          this.bump('events.markResult')
          if (this.beforeMark) {
            const hook = this.beforeMark
            this.beforeMark = null
            hook(id)
          }
          const doc = this.getEvent(id)
          if (!doc || doc['claimToken'] !== token) return null
          const updated: Record<string, unknown> = {
            ...doc,
            status: input.status,
            lastError: input.lastError,
            processingAt: null,
            claimToken: null,
            processedAt: input.status === 'FAILED' ? null : new Date(),
          }
          if (typeof input.planCode === 'string' && input.planCode) updated['planCode'] = input.planCode
          this.events.set(id, updated)
          return { ...updated, claimToken: null } as unknown as NonNullable<EventDoc>
        },
        getById: async (id) => {
          const doc = this.getEvent(id)
          return doc ? ({ ...doc, claimToken: null } as unknown as NonNullable<EventDoc>) : null
        },
        listPendingIds: async (limit = 100) =>
          [...this.events.values()]
            .filter((doc) => doc['status'] === 'RECEIVED')
            .slice(0, limit)
            .map((doc) => String(doc['caktoEventId'])),
        findPendingLifecycleEventIds: async () => {
          this.bump('events.findPendingLifecycle')
          return [...this.lifecyclePending]
        },
      },
      mappings: {
        findActiveMapping: async (kind, externalId) => {
          const planCode = this.mappings.get(`${kind}:${externalId}`)
          return planCode ? { planCode } : null
        },
      },
      plans: {
        isActivePaid: async (planCode) => {
          this.bump('plans.isActivePaid')
          return this.activePlans.has(planCode)
        },
      },
      users: {
        findByEmail: async (email) => this.usersByEmail.get(email.toLowerCase()) ?? null,
        findById: async (id) => this.usersById.get(id) ?? null,
        create: async (input) => {
          this.bump('users.create')
          if (this.usersByEmail.has(input.email.toLowerCase())) {
            const error = new Error('duplicate') as Error & { code?: number }
            error.code = 11000
            throw error
          }
          const id = `user-${++this.userSeq}`
          const user = this.seedUser({
            id,
            name: input.name || input.email.split('@')[0] || 'Cliente DMGo',
            email: input.email,
            plan: input.plan,
            type: 'user',
            manualAccess: false,
          })
          return { user, verificationUrl: `http://localhost:5173/validate?token=tok-${id}` }
        },
        updatePlan: async (id, plan, _now, options) => {
          this.bump('users.updatePlan')
          this.updatePlanOptions.push({ id, wasInactive: options?.wasInactive })
          const user = this.usersById.get(id)
          if (!user) return
          const updated = { ...user, plan, manualAccess: false }
          this.usersById.set(id, updated)
          this.usersByEmail.set(updated.email, updated)
        },
        updatePlanSource: async (id) => {
          this.bump(`users.updatePlanSource:${id}`)
        },
        downgradeToFree: async (id) => {
          this.bump('users.downgradeToFree')
          const user = this.usersById.get(id)
          if (!user) return
          const updated = { ...user, plan: 'free', manualAccess: false }
          this.usersById.set(id, updated)
          this.usersByEmail.set(updated.email, updated)
        },
      },
      subscriptions: {
        findLatestByUserId: async (userId) => {
          const list = [...this.subscriptions.values()].filter((sub) => sub.userId === userId)
          return list.length > 0 ? list[list.length - 1] ?? null : null
        },
        updateById: async (id, patch) => {
          this.bump('subscriptions.updateById')
          const sub = this.subscriptions.get(id)
          if (!sub) return
          this.subscriptions.set(id, { ...sub, ...patch })
        },
        create: async (input) => {
          this.bump('subscriptions.create')
          const id = `sub-${++this.subSeq}`
          this.subscriptions.set(id, { ...input, id, cancelAtPeriodEnd: input.cancelAtPeriodEnd })
        },
      },
      locks: {
        acquire: async (key) => {
          this.bump('locks.acquire')
          if (this.failLockAcquire || this.lockedKeys.has(key)) return null
          this.lockedKeys.add(key)
          let released = false
          return {
            release: async () => {
              if (released) return
              released = true
              this.lockedKeys.delete(key)
            },
          }
        },
      },
      email: {
        timeoutMs: this.emailTimeoutMs,
        sendVerification: async (input) => {
          this.bump('email.sendVerification')
          this.emails.push(input)
          if (this.emailBehavior === 'reject') throw new Error('smtp down')
          if (this.emailBehavior === 'hang') return new Promise<{ delivered: boolean }>(() => {})
          return { delivered: this.emailDelivered }
        },
      },
      appLoginUrl: 'http://localhost:5173/login',
      notify: (kind, fields) => {
        this.notifications.push({ kind, fields })
      },
      logger: {
        log: (...args: unknown[]) => this.logs.push(args.map(String).join(' ')),
        warn: (...args: unknown[]) => this.logs.push(args.map(String).join(' ')),
        error: (...args: unknown[]) => this.logs.push(args.map(String).join(' ')),
      },
    }
  }

  async process(core: InstanceType<CoreModule['CaktoProcessorCore']>, id: string) {
    return core.processById(id)
  }
}

function activationPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ord-1',
    status: 'paid',
    amount: 49.9,
    paidAt: '2026-12-01T10:00:00.000Z',
    customer: { id: 1, name: 'Ana Cliente', email: 'ana@example.com' },
    product: { id: 'prod-1', name: 'Plano Criador' },
    offer: { id: 'off-1', name: 'Oferta' },
    subscription: {
      id: 'sub-ext-1',
      status: 'active',
      next_payment_date: '2027-01-01T00:00:00.000Z',
    },
    ...overrides,
  }
}

async function createCore(h: MemoryHarness) {
  const { CaktoProcessorCore } = await loadCoreModule()
  return new CaktoProcessorCore(h.deps())
}

test('CaktoProcessor: ativação cria conta/assinatura, aguarda e-mail e retry é idempotente', async () => {
  const h = new MemoryHarness()
  h.mapping('product', 'prod-1', 'criador')
  const id = h.addEvent('evt-1', 'purchase_approved', activationPayload())
  const core = await createCore(h)

  const result = await h.process(core, id)
  assert.equal(result.claimed, true)
  assert.equal(result.event?.status, 'PROCESSED')
  assert.equal(result.event?.planCode, 'criador')

  const user = h.usersByEmail.get('ana@example.com')
  assert.ok(user)
  assert.equal(user.plan, 'criador')
  assert.equal(user.manualAccess, false)
  assert.equal(h.subscriptions.size, 1)
  const sub = [...h.subscriptions.values()][0]
  assert.equal(sub?.status, 'active')
  assert.equal(sub?.planType, 'criador')
  assert.equal(sub?.externalSubscriptionId, 'sub-ext-1')
  assert.equal((sub as Record<string, unknown>)['provider'], 'cakto')

  // E-mail de validação de e-mail (conta nasce pendente) foi aguardado antes de concluir PROCESSED.
  assert.equal(h.emails.length, 1)
  assert.equal(h.emails[0]?.email, 'ana@example.com')
  assert.equal(h.emails[0]?.name, 'Ana Cliente')
  assert.equal(h.emails[0]?.verificationUrl, 'http://localhost:5173/validate?token=tok-user-1')

  // Retry de evento já PROCESSED: não reivindica e não duplica efeitos.
  const usersCreateBefore = h.calls['users.create'] ?? 0
  const retry = await h.process(core, id)
  assert.equal(retry.claimed, false)
  assert.equal(retry.event?.status, 'PROCESSED')
  assert.equal(h.calls['users.create'] ?? 0, usersCreateBefore)
  assert.equal(h.subscriptions.size, 1)
})

test('CaktoProcessor: renovação atualiza período/plano na mesma assinatura (oferta > produto)', async () => {
  const h = new MemoryHarness()
  h.mapping('offer', 'off-1', 'pro')
  h.mapping('product', 'prod-1', 'criador')
  const user = h.seedUser({ id: 'user-1', email: 'ana@example.com', plan: 'criador' })
  h.seedSubscription({
    id: 'sub-local-1',
    userId: user.id,
    planType: 'criador',
    lastEventAt: new Date('2026-11-01T00:00:00.000Z'),
    externalSubscriptionId: 'sub-ext-1',
  })
  const payload = activationPayload({
    id: 'ord-renew',
    paidAt: '2026-12-15T09:00:00.000Z',
  })
  const id = h.addEvent('evt-renew', 'subscription_renewed', payload)
  const core = await createCore(h)
  const result = await h.process(core, id)

  assert.equal(result.claimed, true)
  assert.equal(result.event?.status, 'PROCESSED')
  assert.equal(result.event?.planCode, 'pro')
  assert.equal(h.subscriptions.size, 1)
  const sub = h.subscriptions.get('sub-local-1')
  assert.equal(sub?.status, 'active')
  assert.equal(sub?.planType, 'pro')
  assert.equal((sub?.lastEventAt as Date).toISOString(), '2026-12-15T09:00:00.000Z')
  assert.equal((sub?.currentPeriodEnd as Date).toISOString(), '2027-01-01T00:00:00.000Z')
  assert.equal(h.usersById.get('user-1')?.plan, 'pro')
})

test('CaktoProcessor: pagar após vencer sinaliza wasInactive (automações seguem desligadas); renovar ativo não', async () => {
  // Usuário vencido: assinatura existente já passou do período + tolerância.
  const expired = new MemoryHarness()
  expired.mapping('product', 'prod-1', 'criador')
  const u1 = expired.seedUser({ id: 'u-exp', email: 'ana@example.com', plan: 'free' })
  expired.seedSubscription({
    id: 's-exp',
    userId: u1.id,
    planType: 'criador',
    status: 'active',
    currentPeriodEnd: new Date('2020-01-01T00:00:00.000Z'),
  })
  const idExp = expired.addEvent('evt-exp', 'purchase_approved', activationPayload())
  const coreExp = await createCore(expired)
  await expired.process(coreExp, idExp)
  assert.equal(expired.updatePlanOptions[0]?.wasInactive, true)

  // Usuário ativo: renovação antes do fim do período não desliga automações.
  const active = new MemoryHarness()
  active.mapping('product', 'prod-1', 'criador')
  const u2 = active.seedUser({ id: 'u-ok', email: 'bia@example.com', plan: 'criador' })
  active.seedSubscription({
    id: 's-ok',
    userId: u2.id,
    planType: 'criador',
    status: 'active',
    currentPeriodEnd: new Date('2099-01-01T00:00:00.000Z'),
  })
  const idOk = active.addEvent(
    'evt-ok',
    'subscription_renewed',
    activationPayload({
      customer: { id: 2, name: 'Bia', email: 'bia@example.com' },
      subscription: {
        id: 'sub-ext-2',
        status: 'active',
        next_payment_date: '2099-02-01T00:00:00.000Z',
      },
    }),
  )
  const coreOk = await createCore(active)
  await active.process(coreOk, idOk)
  assert.equal(active.updatePlanOptions[0]?.wasInactive, false)
})

test('CaktoProcessor: cancelamento mantém plano; sem usuário/assinatura vira FAILED reprocessável', async () => {
  const h = new MemoryHarness()
  const payload = {
    id: 'ord-cancel',
    status: 'canceled',
    customer: { email: 'bia@example.com', name: 'Bia' },
    subscription: { id: 'sub-bia', canceledAt: '2026-12-18T08:00:00.000Z' },
  }
  const id = h.addEvent('evt-cancel', 'subscription_canceled', payload)
  const core = await createCore(h)

  // Sem conta ainda → FAILED reprocessável (não IGNORED terminal).
  const first = await h.process(core, id)
  assert.equal(first.claimed, true)
  assert.equal(first.event?.status, 'FAILED')
  assert.equal(first.event?.lastError, 'user-not-found')

  // Conta existe, mas sem assinatura provisionada → ainda FAILED.
  const user = h.seedUser({ id: 'user-bia', email: 'bia@example.com', plan: 'criador' })
  const second = await h.process(core, id)
  assert.equal(second.claimed, true)
  assert.equal(second.event?.status, 'FAILED')
  assert.equal(second.event?.lastError, 'subscription-not-found')

  // Assinatura provisionada → retry aplica cancelamento mantendo o plano.
  h.seedSubscription({ id: 'sub-bia-local', userId: user.id, planType: 'criador' })
  const third = await h.process(core, id)
  assert.equal(third.claimed, true)
  assert.equal(third.event?.status, 'PROCESSED')
  const sub = h.subscriptions.get('sub-bia-local')
  assert.equal(sub?.status, 'canceled')
  assert.equal((sub as Record<string, unknown>)['cancelAtPeriodEnd'], true)
  assert.equal(h.usersById.get('user-bia')?.plan, 'criador')
  assert.equal(h.calls['users.updatePlanSource:user-bia'], 1)

  // Retry após PROCESSED continua bloqueado no claim (idempotente).
  const fourth = await h.process(core, id)
  assert.equal(fourth.claimed, false)
  assert.equal(fourth.event?.status, 'PROCESSED')
})

test('CaktoProcessor: inadimplência marca past_due sem revogar e sem assinatura fica FAILED', async () => {
  const h = new MemoryHarness()
  const payload = {
    id: 'ord-late',
    customer: { email: 'caio@example.com' },
    updatedAt: '2026-12-19T12:00:00.000Z',
  }
  const id = h.addEvent('evt-late', 'subscription_late', payload)
  const core = await createCore(h)
  const noUser = await h.process(core, id)
  assert.equal(noUser.event?.status, 'FAILED')
  assert.equal(noUser.event?.lastError, 'user-not-found')

  const user = h.seedUser({ id: 'user-caio', email: 'caio@example.com', plan: 'pro' })
  const noSub = await h.process(core, id)
  assert.equal(noSub.event?.status, 'FAILED')
  assert.equal(noSub.event?.lastError, 'subscription-not-found')

  h.seedSubscription({ id: 'sub-caio', userId: user.id, planType: 'pro' })
  const ok = await h.process(core, id)
  assert.equal(ok.event?.status, 'PROCESSED')
  assert.equal(h.subscriptions.get('sub-caio')?.status, 'past_due')
  // Plano não é revogado na inadimplência.
  assert.equal(h.usersById.get('user-caio')?.plan, 'pro')
})

test('CaktoProcessor: refund/chargeback revogam para free; manualAccess e admin preservados', async () => {
  const h = new MemoryHarness()
  const core = await createCore(h)

  // Refund usuário comum → free.
  const u1 = h.seedUser({ id: 'u1', email: 'u1@example.com', plan: 'pro' })
  h.seedSubscription({ id: 's1', userId: u1.id, planType: 'pro' })
  const e1 = h.addEvent('e1', 'refund', {
    id: 'ord-1',
    customer: { email: 'u1@example.com' },
    refundedAt: '2026-12-10T12:00:00.000Z',
  })
  const r1 = await h.process(core, e1)
  assert.equal(r1.event?.status, 'PROCESSED')
  assert.equal(h.usersById.get('u1')?.plan, 'free')
  assert.equal(h.usersById.get('u1')?.manualAccess, false)
  assert.equal(h.subscriptions.get('s1')?.status, 'canceled')
  assert.equal((h.subscriptions.get('s1') as Record<string, unknown>)['cancelAtPeriodEnd'], false)

  // manualAccess=true preservado (chargeback).
  const u2 = h.seedUser({ id: 'u2', email: 'u2@example.com', plan: 'agencia', manualAccess: true })
  h.seedSubscription({ id: 's2', userId: u2.id, planType: 'agencia' })
  const e2 = h.addEvent('e2', 'chargeback', {
    id: 'ord-2',
    customer: { email: 'u2@example.com' },
    chargedbackAt: '2026-12-11T12:00:00.000Z',
  })
  const r2 = await h.process(core, e2)
  assert.equal(r2.event?.status, 'IGNORED')
  assert.equal(r2.event?.lastError, 'manual-access-preserved')
  assert.equal(h.usersById.get('u2')?.plan, 'agencia')
  assert.equal(h.usersById.get('u2')?.manualAccess, true)

  // Admin preservado (refund).
  const u3 = h.seedUser({ id: 'u3', email: 'admin@example.com', plan: 'pro', type: 'admin' })
  h.seedSubscription({ id: 's3', userId: u3.id, planType: 'pro' })
  const e3 = h.addEvent('e3', 'refund', {
    id: 'ord-3',
    customer: { email: 'admin@example.com' },
    refundedAt: '2026-12-12T12:00:00.000Z',
  })
  const r3 = await h.process(core, e3)
  assert.equal(r3.event?.status, 'IGNORED')
  assert.equal(r3.event?.lastError, 'admin-preserved')
  assert.equal(h.usersById.get('u3')?.plan, 'pro')
  assert.equal(h.usersById.get('u3')?.type, 'admin')

  // Usuário sem assinatura provisionada → FAILED reprocessável.
  const u4 = h.seedUser({ id: 'u4', email: 'u4@example.com', plan: 'pro' })
  void u4
  const e4 = h.addEvent('e4', 'refund', {
    id: 'ord-4',
    customer: { email: 'u4@example.com' },
    refundedAt: '2026-12-13T12:00:00.000Z',
  })
  const r4 = await h.process(core, e4)
  assert.equal(r4.event?.status, 'FAILED')
  assert.equal(r4.event?.lastError, 'subscription-not-found')
})

test('CaktoProcessor: stale-event só com timestamp explícito de ocorrência', async () => {
  const h = new MemoryHarness()
  const core = await createCore(h)
  h.mapping('product', 'prod-1', 'criador')

  const user = h.seedUser({ id: 'stu', email: 'stale@example.com', plan: 'criador' })
  h.seedSubscription({
    id: 's-stale',
    userId: user.id,
    planType: 'criador',
    lastEventAt: new Date('2026-12-20T00:00:00.000Z'),
  })

  // subscription_canceled com APENAS createdAt antigo: createdAt não é ocorrência
  // → cai em receivedAt/agora, NÃO é stale e o cancelamento é aplicado.
  const e1 = h.addEvent('e-stale-1', 'subscription_canceled', {
    id: 'ord-stale-1',
    createdAt: '2020-01-01T00:00:00.000Z',
    customer: { email: 'stale@example.com' },
  })
  const r1 = await h.process(core, e1)
  assert.equal(r1.event?.status, 'PROCESSED')
  assert.equal(h.subscriptions.get('s-stale')?.status, 'canceled')

  // subscription_canceled com canceledAt explícito anterior ao lastEventAt → stale.
  h.subscriptions.set('s-stale', {
    ...(h.subscriptions.get('s-stale') as SubRecord & Record<string, unknown>),
    status: 'active',
    cancelAtPeriodEnd: false,
    lastEventAt: new Date('2026-12-20T00:00:00.000Z'),
  })
  const e2 = h.addEvent('e-stale-2', 'subscription_canceled', {
    id: 'ord-stale-2',
    canceledAt: '2026-12-01T00:00:00.000Z',
    customer: { email: 'stale@example.com' },
  })
  const r2 = await h.process(core, e2)
  assert.equal(r2.event?.status, 'IGNORED')
  assert.equal(r2.event?.lastError, 'stale-event')
  assert.equal(h.subscriptions.get('s-stale')?.status, 'active')

  // refund sem refundedAt/updatedAt (só createdAt antigo) também não é stale.
  const u2 = h.seedUser({ id: 'stu2', email: 'stale2@example.com', plan: 'pro' })
  h.seedSubscription({
    id: 's-stale2',
    userId: u2.id,
    planType: 'pro',
    lastEventAt: new Date('2026-12-20T00:00:00.000Z'),
  })
  const e3 = h.addEvent('e-stale-3', 'refund', {
    id: 'ord-stale-3',
    createdAt: '2020-01-01T00:00:00.000Z',
    customer: { email: 'stale2@example.com' },
  })
  const r3 = await h.process(core, e3)
  assert.equal(r3.event?.status, 'PROCESSED')
  assert.equal(h.usersById.get('stu2')?.plan, 'free')
})

test('CaktoProcessor: claim perdido não aplica efeitos e markResult com token errado é no-op', async () => {
  const h = new MemoryHarness()
  h.mapping('product', 'prod-1', 'criador')
  const id = h.addEvent('evt-lost', 'purchase_approved', activationPayload())
  const core = await createCore(h)

  // ownsClaim=false (lease expirado/claim tomado): nenhum efeito de domínio.
  h.ownsClaimOverride = () => false
  const lost = await h.process(core, id)
  assert.equal(lost.claimed, false)
  assert.equal(h.usersByEmail.size, 0)
  assert.equal(h.subscriptions.size, 0)
  assert.equal(h.emails.length, 0)
  assert.equal(h.calls['events.markResult'] ?? 0, 0)
  assert.equal(h.events.get(id)?.['status'], 'RECEIVED')

  // Dono no início, mas claim trocado antes de gravar o resultado:
  // markResult filtra pelo token → retorna null e status não é sobrescrito.
  h.ownsClaimOverride = null
  // Simula lease expirado para permitir novo claim do mesmo evento.
  const stranded = h.events.get(id)
  if (stranded) h.events.set(id, { ...stranded, processingAt: new Date(Date.now() - 120_000) })
  h.beforeMark = (eventId) => {
    const doc = h.events.get(eventId)
    if (doc) h.events.set(eventId, { ...doc, claimToken: 'outro-worker-token' })
  }
  const overwriteAttempt = await h.process(core, id)
  assert.equal(overwriteAttempt.claimed, false)
  assert.equal(h.events.get(id)?.['status'], 'RECEIVED')
  assert.equal(h.events.get(id)?.['claimToken'], 'outro-worker-token')
})

test('CaktoProcessor: sem mapeamento fica FAILED unmapped-product; retry após mapear concede', async () => {
  const h = new MemoryHarness()
  const id = h.addEvent('evt-unmapped', 'purchase_approved', activationPayload({ id: 'ord-u' }))
  const core = await createCore(h)

  const first = await h.process(core, id)
  assert.equal(first.claimed, true)
  assert.equal(first.event?.status, 'FAILED')
  assert.equal(first.event?.lastError, 'unmapped-product')
  assert.equal(first.event?.planCode, null)
  assert.equal(h.usersByEmail.size, 0)
  assert.equal(h.subscriptions.size, 0)
  assert.equal(h.emails.length, 0)

  h.mapping('product', 'prod-1', 'pro')
  const second = await h.process(core, id)
  assert.equal(second.claimed, true)
  assert.equal(second.event?.status, 'PROCESSED')
  assert.equal(second.event?.planCode, 'pro')
  assert.equal(h.usersByEmail.get('ana@example.com')?.plan, 'pro')
})

test('CaktoProcessor: lock ocupado vira FAILED reprocessável; ativações concorrentes não duplicam assinatura', async () => {
  const h = new MemoryHarness()
  h.mapping('product', 'prod-1', 'criador')
  const id = h.addEvent('evt-lock', 'purchase_approved', activationPayload({ id: 'ord-lock' }))
  const core = await createCore(h)

  h.failLockAcquire = true
  const busy = await h.process(core, id)
  assert.equal(busy.claimed, true)
  assert.equal(busy.event?.status, 'FAILED')
  assert.equal(busy.event?.lastError, 'user-lock-busy')
  assert.equal(h.usersByEmail.size, 0)

  h.failLockAcquire = false
  const retried = await h.process(core, id)
  assert.equal(retried.event?.status, 'PROCESSED')
  assert.equal(h.subscriptions.size, 1)

  // Concorrência: ativação 1 segura o lock enquanto aguarda o e-mail (timeout
  // curto); ativação 2 do mesmo e-mail falha como user-lock-busy e não duplica.
  const h2 = new MemoryHarness()
  h2.mapping('product', 'prod-1', 'criador')
  h2.emailBehavior = 'hang'
  h2.emailTimeoutMs = 80
  const id1 = h2.addEvent('conc-1', 'purchase_approved', activationPayload({ id: 'ord-conc-1' }))
  const id2 = h2.addEvent(
    'conc-2',
    'purchase_approved',
    activationPayload({ id: 'ord-conc-2', paidAt: '2026-12-02T10:00:00.000Z' }),
  )
  const core2 = await createCore(h2)

  const startedAt = Date.now()
  const p1 = h2.process(core2, id1)
  // Espera a conta ser criada (p1 já está aguardando o e-mail dentro do lock).
  for (let attempt = 0; attempt < 100 && h2.usersByEmail.size === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(h2.usersByEmail.size, 1)
  const r2 = await h2.process(core2, id2)
  assert.equal(r2.event?.status, 'FAILED')
  assert.equal(r2.event?.lastError, 'user-lock-busy')

  const r1 = await p1
  const elapsed = Date.now() - startedAt
  assert.equal(r1.event?.status, 'PROCESSED')
  assert.ok(elapsed >= 60 && elapsed < 2_000, `timeout de e-mail deveria ser curto (elapsed=${elapsed}ms)`)
  assert.equal(h2.subscriptions.size, 1)
  assert.equal(h2.usersByEmail.size, 1)
  assert.equal(h2.emails.length, 1)
})

test('CaktoProcessor: reconciliação devolve followUpIds de eventos de ciclo de vida pendentes', async () => {
  const h = new MemoryHarness()
  h.mapping('product', 'prod-1', 'criador')
  h.lifecyclePending = ['evt-refund-pendente']
  const id = h.addEvent('evt-act', 'purchase_approved', activationPayload({ id: 'ord-reconcile' }))
  const core = await createCore(h)

  const result = await h.process(core, id)
  assert.equal(result.claimed, true)
  assert.equal(result.event?.status, 'PROCESSED')
  assert.deepEqual(result.followUpIds, ['evt-refund-pendente'])
  assert.equal(h.calls['events.findPendingLifecycle'] ?? 0, 1)
})

test('CaktoProcessor: falha/timeout do e-mail não falha a ativação (loga e conclui PROCESSED)', async () => {
  const h = new MemoryHarness()
  h.mapping('product', 'prod-1', 'criador')
  h.emailBehavior = 'reject'
  const id = h.addEvent('evt-email', 'purchase_approved', activationPayload({ id: 'ord-email' }))
  const core = await createCore(h)
  const result = await h.process(core, id)
  assert.equal(result.event?.status, 'PROCESSED')
  assert.equal(h.usersByEmail.get('ana@example.com')?.plan, 'criador')
  assert.ok(h.logs.some((line) => line.includes('falha ao enviar e-mail de validação')))
})

test('hadActiveAccessBeforePayment: admin, Gift com validade, assinatura com tolerância e cancelamento', async () => {
  const { hadActiveAccessBeforePayment } = await loadCoreModule()
  const now = new Date('2026-03-10T12:00:00.000Z')
  const user = (over: Partial<UserRecord>) =>
    ({ id: 'u', type: 'user', ...over }) as unknown as UserRecord
  const sub = (over: Partial<SubRecord>) =>
    ({ id: 's', userId: 'u', planType: 'pro', ...over }) as unknown as SubRecord

  assert.equal(hadActiveAccessBeforePayment(user({ type: 'admin' }), null, now), true)

  // Gift: sem expiração ou com data futura está ativo; data passada está vencido.
  assert.equal(hadActiveAccessBeforePayment(user({ manualAccess: true, accessExpiresAt: null }), null, now), true)
  assert.equal(
    hadActiveAccessBeforePayment(
      user({ manualAccess: true, accessExpiresAt: new Date('2026-03-11T00:00:00.000Z') }),
      null,
      now,
    ),
    true,
  )
  assert.equal(
    hadActiveAccessBeforePayment(
      user({ manualAccess: true, accessExpiresAt: new Date('2026-03-09T00:00:00.000Z') }),
      null,
      now,
    ),
    false,
  )

  // Assinatura ativa/trial/past_due: vale até o fim do período + 24h de tolerância.
  assert.equal(hadActiveAccessBeforePayment(user({}), null, now), false)
  assert.equal(
    hadActiveAccessBeforePayment(
      user({}),
      sub({ status: 'active', currentPeriodEnd: new Date('2026-03-09T13:00:00.000Z') }),
      now,
    ),
    true,
  )
  assert.equal(
    hadActiveAccessBeforePayment(
      user({}),
      sub({ status: 'active', currentPeriodEnd: new Date('2026-03-09T10:00:00.000Z') }),
      now,
    ),
    false,
  )
  assert.equal(
    hadActiveAccessBeforePayment(
      user({}),
      sub({ status: 'past_due', currentPeriodEnd: new Date('2026-03-09T13:00:00.000Z') }),
      now,
    ),
    true,
  )

  // Cancelada: só mantém acesso até o fim do período pago, sem tolerância.
  assert.equal(
    hadActiveAccessBeforePayment(
      user({}),
      sub({ status: 'canceled', cancelAtPeriodEnd: true, currentPeriodEnd: new Date('2026-03-10T13:00:00.000Z') }),
      now,
    ),
    true,
  )
  assert.equal(
    hadActiveAccessBeforePayment(
      user({}),
      sub({ status: 'canceled', cancelAtPeriodEnd: true, currentPeriodEnd: new Date('2026-03-10T11:00:00.000Z') }),
      now,
    ),
    false,
  )
  assert.equal(
    hadActiveAccessBeforePayment(
      user({}),
      sub({ status: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: new Date('2099-01-01T00:00:00.000Z') }),
      now,
    ),
    false,
  )
  assert.equal(
    hadActiveAccessBeforePayment(
      user({}),
      sub({ status: 'unpaid', currentPeriodEnd: new Date('2099-01-01T00:00:00.000Z') }),
      now,
    ),
    false,
  )
})
