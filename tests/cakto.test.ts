import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'

process.env['ENVIRONMENT'] = 'DEVELOP'

function sign(secret: string, timestamp: string, rawBody: Buffer): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')
}

test('Cakto: HMAC válido, inválido, timestamp expirado e múltiplos segredos', async () => {
  const { verifyCaktoSignature, parseCaktoSecrets } = await import(
    '../src/modules/payments/cakto/caktoSignature.ts'
  )
  const nowMs = 1_800_000_000_000
  const timestamp = String(Math.floor(nowMs / 1000))
  const rawBody = Buffer.from('{"event":"purchase_approved","data":{"id":"ord-1"}}', 'utf8')
  const sig = sign('segredo-a', timestamp, rawBody)

  // Válida com um segredo.
  const ok = verifyCaktoSignature(
    rawBody,
    { 'x-cakto-signature': `v1=${sig}`, 'x-cakto-timestamp': timestamp },
    { secretsRaw: 'segredo-a', nowMs },
  )
  assert.equal(ok.ok, true)
  assert.equal(ok.reason, 'hmac')

  // Assinatura inválida (corpo adulterado).
  const tampered = Buffer.from('{"event":"purchase_approved","data":{"id":"ord-2"}}', 'utf8')
  const invalid = verifyCaktoSignature(
    tampered,
    { 'x-cakto-signature': `v1=${sig}`, 'x-cakto-timestamp': timestamp },
    { secretsRaw: 'segredo-a', nowMs },
  )
  assert.equal(invalid.ok, false)
  assert.equal(invalid.reason, 'invalid-signature')

  // Timestamp expirado (fora da tolerância de 300s).
  const oldTimestamp = String(Math.floor(nowMs / 1000) - 301)
  const oldSig = sign('segredo-a', oldTimestamp, rawBody)
  const expired = verifyCaktoSignature(
    rawBody,
    { 'x-cakto-signature': `v1=${oldSig}`, 'x-cakto-timestamp': oldTimestamp },
    { secretsRaw: 'segredo-a', nowMs, toleranceSeconds: 300 },
  )
  assert.equal(expired.ok, false)
  assert.equal(expired.reason, 'timestamp-out-of-tolerance')

  // Vários segredos separados por vírgula: casa com qualquer um.
  const sigB = sign('segredo-b', timestamp, rawBody)
  const multiple = verifyCaktoSignature(
    rawBody,
    { 'x-cakto-signature': `v1=${sigB}`, 'x-cakto-timestamp': timestamp },
    { secretsRaw: 'segredo-a, segredo-b ,segredo-c', nowMs },
  )
  assert.equal(multiple.ok, true)

  // Sem headers / versão desconhecida.
  const missing = verifyCaktoSignature(rawBody, {}, { secretsRaw: 'segredo-a', nowMs })
  assert.equal(missing.reason, 'missing-signature')
  const unsupported = verifyCaktoSignature(
    rawBody,
    { 'x-cakto-signature': `v2=${sig}`, 'x-cakto-timestamp': timestamp },
    { secretsRaw: 'segredo-a', nowMs },
  )
  assert.equal(unsupported.reason, 'unsupported-signature-version')

  assert.deepEqual(parseCaktoSecrets(' a , b,, c '), ['a', 'b', 'c'])
})

test('Cakto: fallback pelo secret do corpo e fail-closed sem segredo (503)', async () => {
  const { authenticateCaktoRequest, hasCaktoWebhookSecret } = await import(
    '../src/modules/payments/cakto/caktoSignature.ts'
  )
  const rawBody = Buffer.from('{"event":"purchase_approved","secret":"corpo-ok","data":{"id":"1"}}')
  const parsedBody = { event: 'purchase_approved', secret: 'corpo-ok', data: { id: '1' } }

  // Sem segredo configurado → 503 (lógica fail-closed).
  const unconfigured = authenticateCaktoRequest(
    { rawBody, headers: {}, parsedBody },
    { secretsRaw: '' },
  )
  assert.equal(unconfigured.ok, false)
  if (!unconfigured.ok) {
    assert.equal(unconfigured.status, 503)
    assert.equal(unconfigured.reason, 'secret-not-configured')
  }
  assert.equal(hasCaktoWebhookSecret(''), false)
  assert.equal(hasCaktoWebhookSecret('a,b'), true)

  // Fallback aceita o secret do corpo quando permitido.
  const fallback = authenticateCaktoRequest(
    { rawBody, headers: {}, parsedBody },
    { secretsRaw: 'outro, corpo-ok', allowBodySecret: true },
  )
  assert.equal(fallback.ok, true)
  if (fallback.ok) assert.equal(fallback.method, 'body-secret')

  // Secret errado → 401.
  const wrong = authenticateCaktoRequest(
    { rawBody, headers: {}, parsedBody: { ...parsedBody, secret: 'errado' } },
    { secretsRaw: 'corpo-ok', allowBodySecret: true },
  )
  assert.equal(wrong.ok, false)
  if (!wrong.ok) assert.equal(wrong.status, 401)

  // Fallback desligado → 401 mesmo com secret correto no corpo.
  const disabled = authenticateCaktoRequest(
    { rawBody, headers: {}, parsedBody },
    { secretsRaw: 'corpo-ok', allowBodySecret: false },
  )
  assert.equal(disabled.ok, false)
  if (!disabled.ok) assert.equal(disabled.status, 401)

  // Headers de assinatura presentes mas inválidos → 401, NUNCA cai no body secret.
  const invalidHmacWithBodySecret = authenticateCaktoRequest(
    {
      rawBody,
      headers: { 'x-cakto-signature': 'v1=deadbeef', 'x-cakto-timestamp': '1800000000' },
      parsedBody,
    },
    { secretsRaw: 'corpo-ok', allowBodySecret: true, nowMs: 1_800_000_000_000 },
  )
  assert.equal(invalidHmacWithBodySecret.ok, false)
  if (!invalidHmacWithBodySecret.ok) assert.equal(invalidHmacWithBodySecret.status, 401)

  const expiredHmacWithBodySecret = authenticateCaktoRequest(
    {
      rawBody,
      headers: {
        'x-cakto-signature': `v1=${sign('corpo-ok', '1', rawBody)}`,
        'x-cakto-timestamp': '1',
      },
      parsedBody,
    },
    { secretsRaw: 'corpo-ok', allowBodySecret: true, nowMs: 1_800_000_000_000 },
  )
  assert.equal(expiredHmacWithBodySecret.ok, false)
  if (!expiredHmacWithBodySecret.ok) assert.equal(expiredHmacWithBodySecret.status, 401)

  // HMAC válido vence mesmo com body secret ausente/errado.
  const nowMs = 1_800_000_000_000
  const timestamp = String(Math.floor(nowMs / 1000))
  const sig = sign('corpo-ok', timestamp, rawBody)
  const hmac = authenticateCaktoRequest(
    {
      rawBody,
      headers: { 'x-cakto-signature': `v1=${sig}`, 'x-cakto-timestamp': timestamp },
      parsedBody: { event: 'purchase_approved', secret: 'errado', data: { id: '1' } },
    },
    { secretsRaw: 'corpo-ok', allowBodySecret: false, nowMs },
  )
  assert.equal(hmac.ok, true)
  if (hmac.ok) assert.equal(hmac.method, 'hmac')
})

test('Cakto: normalização de payload objeto e array (Webhook V2)', async () => {
  const { normalizeCaktoEvents } = await import('../src/modules/payments/cakto/caktoPayload.ts')

  const single = normalizeCaktoEvents({ event: 'purchase_approved', data: { id: 'ord-1' } })
  assert.equal(single.length, 1)
  assert.equal(single[0]?.event, 'purchase_approved')
  assert.equal(single[0]?.data['id'], 'ord-1')
  assert.equal(single[0]?.itemIndex, 0)

  const v2 = normalizeCaktoEvents({
    event: 'Purchase_Approved',
    data: [{ id: 'ord-main' }, { id: 'ord-bump' }],
  })
  assert.equal(v2.length, 2)
  assert.deepEqual(
    v2.map((item) => item.data['id']),
    ['ord-main', 'ord-bump'],
  )
  assert.equal(v2[0]?.event, 'purchase_approved')
  assert.equal(v2[1]?.itemIndex, 1)

  assert.deepEqual(normalizeCaktoEvents({ event: 'x', data: 'nope' }), [])
  assert.deepEqual(normalizeCaktoEvents({ data: { id: '1' } }), [])
  assert.deepEqual(normalizeCaktoEvents(null), [])
})

test('Cakto: allowlist remove secret, documento, telefone, endereço e cartão', async () => {
  const { allowlistCaktoPayload } = await import('../src/modules/payments/cakto/caktoPayload.ts')

  const data = {
    id: 'ord-1',
    status: 'paid',
    amount: 99.9,
    currency: 'BRL',
    secret: 'nao-pode-vazar',
    customer: {
      id: 42,
      name: 'Maria Souza',
      email: 'maria@example.com',
      phone: '5534999999999',
      docType: 'cpf',
      docNumber: '12345678909',
      birthDate: '1990-01-01',
      address: { street: 'Rua Secreta', number: '123' },
    },
    card: { number: '4111111111111111', holderName: 'Maria', lastDigits: '1111' },
    pix: { qrCode: '00020126...' },
    product: { id: 'prod-1', name: 'Plano Pro', status: 'active' },
    offer: { id: 'off-1', name: 'Pro Mensal', price: 99.9 },
    subscription: {
      id: 'sub-1',
      status: 'active',
      current_period: 2,
      next_payment_date: '2027-01-19T00:00:00-03:00',
    },
  }

  const result = allowlistCaktoPayload(data)
  const serialized = JSON.stringify(result)
  assert.equal(result['secret'], undefined)
  assert.equal(result['amount'], 99.9)
  assert.deepEqual(result['customer'], {
    id: 42,
    name: 'Maria Souza',
    email: 'maria@example.com',
  })
  assert.equal(
    (result['product'] as Record<string, unknown>)['id'],
    'prod-1',
  )
  assert.equal((result['offer'] as Record<string, unknown>)['id'], 'off-1')
  assert.equal(
    (result['subscription'] as Record<string, unknown>)['id'],
    'sub-1',
  )
  assert.equal(
    (result['subscription'] as Record<string, unknown>)['next_payment_date'],
    '2027-01-19T00:00:00-03:00',
  )
  for (const forbidden of [
    'nao-pode-vazar',
    '12345678909',
    '5534999999999',
    '4111111111111111',
    'Rua Secreta',
    'docNumber',
    'phone',
    'address',
    'card',
    'pix',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `não deveria conter ${forbidden}`)
  }
})

test('Cakto: extração de campos e classificação dos eventos', async () => {
  const { classifyCaktoEvent, extractCaktoEventInfo } = await import(
    '../src/modules/payments/cakto/caktoPayload.ts'
  )

  assert.equal(classifyCaktoEvent('purchase_approved').action, 'activate')
  assert.equal(classifyCaktoEvent('subscription_created').action, 'activate')
  assert.equal(classifyCaktoEvent('subscription_renewed').action, 'activate')
  assert.equal(classifyCaktoEvent('subscription_late_recovered').action, 'activate')
  assert.equal(classifyCaktoEvent('subscription_paused').action, 'cancel')
  assert.equal(classifyCaktoEvent('subscription_canceled').action, 'cancel')
  assert.equal(classifyCaktoEvent('subscription_late').action, 'past_due')
  assert.equal(classifyCaktoEvent('subscription_renewal_refused').action, 'past_due')
  assert.equal(classifyCaktoEvent('refund').action, 'revoke')
  assert.equal(classifyCaktoEvent('chargeback').action, 'revoke')
  for (const ignored of [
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
  ]) {
    const result = classifyCaktoEvent(ignored)
    assert.equal(result.action, 'ignore', ignored)
    assert.equal(result.reason, 'not-actionable', ignored)
  }
  const unknown = classifyCaktoEvent('evento_desconhecido')
  assert.equal(unknown.action, 'ignore')
  assert.equal(unknown.reason, 'unsupported-event')

  const info = extractCaktoEventInfo('purchase_approved', {
    id: 'ord-1',
    status: 'PAID',
    amount: 49.9,
    createdAt: '2026-12-01T10:00:00-03:00',
    customer: { name: 'Ana', email: 'ANA@EXAMPLE.COM' },
    product: { id: 'prod-1', name: 'Criador' },
    offer: { id: 'off-1' },
    subscription: { id: 'sub-1', next_payment_date: '2027-01-01T00:00:00Z' },
  })
  assert.equal(info.orderId, 'ord-1')
  assert.equal(info.orderStatus, 'paid')
  assert.equal(info.email, 'ana@example.com')
  assert.equal(info.customerName, 'Ana')
  assert.equal(info.productId, 'prod-1')
  assert.equal(info.offerId, 'off-1')
  assert.equal(info.amount, 49.9)
  assert.equal(info.externalSubscriptionId, 'sub-1')
  assert.equal(info.currentPeriodEnd, '2027-01-01T00:00:00Z')
  assert.equal(info.eventAt, '2026-12-01T10:00:00-03:00')

  // Estorno usa refundedAt como eventAt (não o createdAt original do pedido).
  const refund = extractCaktoEventInfo('refund', {
    id: 'ord-1',
    createdAt: '2026-12-01T10:00:00Z',
    paidAt: '2026-12-01T10:01:00Z',
    refundedAt: '2026-12-10T12:00:00Z',
  })
  assert.equal(refund.eventAt, '2026-12-10T12:00:00Z')

  // Sem campo de ocorrência, estorno NÃO usa createdAt/paidAt (retorna null).
  const refundNoOccurrence = extractCaktoEventInfo('refund', {
    id: 'ord-1',
    createdAt: '2026-12-01T10:00:00Z',
    paidAt: '2026-12-01T10:01:00Z',
  })
  assert.equal(refundNoOccurrence.eventAt, null)

  // Eventos de assinatura: paidAt tem prioridade e createdAt é ignorado.
  const renewal = extractCaktoEventInfo('subscription_renewed', {
    id: 'ord-2',
    createdAt: '2025-01-01T00:00:00Z',
    paidAt: '2026-12-15T09:00:00Z',
  })
  assert.equal(renewal.eventAt, '2026-12-15T09:00:00Z')

  const renewalOnlyCreatedAt = extractCaktoEventInfo('subscription_renewed', {
    id: 'ord-2',
    createdAt: '2025-01-01T00:00:00Z',
  })
  assert.equal(renewalOnlyCreatedAt.eventAt, null)

  const canceled = extractCaktoEventInfo('subscription_canceled', {
    id: 'ord-2',
    createdAt: '2025-01-01T00:00:00Z',
    subscription: { canceledAt: '2026-12-18T08:00:00Z' },
  })
  assert.equal(canceled.eventAt, '2026-12-18T08:00:00Z')

  const chargeback = extractCaktoEventInfo('chargeback', {
    id: 'ord-3',
    createdAt: '2025-01-01T00:00:00Z',
    chargedbackAt: '2026-12-19T07:00:00Z',
  })
  assert.equal(chargeback.eventAt, '2026-12-19T07:00:00Z')

  const updated = extractCaktoEventInfo('subscription_late', {
    id: 'ord-4',
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2026-12-20T06:00:00Z',
  })
  assert.equal(updated.eventAt, '2026-12-20T06:00:00Z')
})

test('Cakto: chave idempotente estável (pedido, período e V2)', async () => {
  const { buildCaktoEventKey } = await import('../src/modules/payments/cakto/caktoPayload.ts')

  const data = { id: 'ord-1', status: 'paid', amount: 10 }
  assert.equal(
    buildCaktoEventKey('purchase_approved', data),
    buildCaktoEventKey('Purchase_Approved', { ...data }),
  )
  assert.notEqual(
    buildCaktoEventKey('purchase_approved', data),
    buildCaktoEventKey('purchase_approved', { ...data, id: 'ord-2' }),
  )
  assert.notEqual(
    buildCaktoEventKey('purchase_approved', data),
    buildCaktoEventKey('refund', data),
  )

  const renewal = { ...data, subscription: { current_period: 2 } }
  assert.equal(buildCaktoEventKey('subscription_renewed', renewal), 'subscription_renewed:ord-1:2')
  assert.notEqual(
    buildCaktoEventKey('subscription_renewed', renewal),
    buildCaktoEventKey('subscription_renewed', { ...data, subscription: { current_period: 3 } }),
  )

  // V2: pedidos diferentes na mesma entrega geram chaves diferentes.
  assert.notEqual(
    buildCaktoEventKey('purchase_approved', { id: 'ord-main' }),
    buildCaktoEventKey('purchase_approved', { id: 'ord-bump' }),
  )

  // Sem id de pedido: hash estável do payload (reentrega idêntica deduplica).
  const noId = { customerEmail: 'a@b.com', offer: { id: 'off-1' }, createdAt: '2026-01-01T00:00:00Z' }
  assert.equal(
    buildCaktoEventKey('checkout_abandonment', noId),
    buildCaktoEventKey('checkout_abandonment', { ...noId }),
  )
  assert.notEqual(
    buildCaktoEventKey('checkout_abandonment', noId),
    buildCaktoEventKey('checkout_abandonment', { ...noId, offer: { id: 'off-2' } }),
  )
})

test('Cakto: resolução de plano por mapeamento local (oferta > produto, só 3 pagos)', async () => {
  const { resolveCaktoPlan, isAllowedCaktoPlanCode } = await import(
    '../src/modules/payments/cakto/caktoPlanResolver.ts'
  )

  assert.equal(isAllowedCaktoPlanCode('criador'), true)
  assert.equal(isAllowedCaktoPlanCode('pro'), true)
  assert.equal(isAllowedCaktoPlanCode('agencia'), true)
  assert.equal(isAllowedCaktoPlanCode('free'), false)
  assert.equal(isAllowedCaktoPlanCode('custom'), false)
  assert.equal(isAllowedCaktoPlanCode(null), false)

  const lookupWith = (
    mappings: Record<string, { planCode: string }>,
  ): { findActiveMapping: (kind: 'product' | 'offer', id: string) => Promise<{ planCode: string } | null> } => ({
    findActiveMapping: async (kind, id) => mappings[`${kind}:${id}`] ?? null,
  })

  // Oferta tem prioridade sobre produto.
  const both = await resolveCaktoPlan(
    { productId: 'prod-1', offerId: 'off-1' },
    lookupWith({
      'product:prod-1': { planCode: 'criador' },
      'offer:off-1': { planCode: 'agencia' },
    }),
  )
  assert.deepEqual(both, { planCode: 'agencia', source: 'offer', externalId: 'off-1' })

  // Sem oferta mapeada → usa produto.
  const byProduct = await resolveCaktoPlan(
    { productId: 'prod-1', offerId: 'off-unknown' },
    lookupWith({ 'product:prod-1': { planCode: 'pro' } }),
  )
  assert.deepEqual(byProduct, { planCode: 'pro', source: 'product', externalId: 'prod-1' })

  // Sem mapeamento ativo (lookup só devolve ativos) → null (fail-closed).
  const unmapped = await resolveCaktoPlan(
    { productId: 'prod-x', offerId: 'off-x' },
    lookupWith({}),
  )
  assert.equal(unmapped, null)

  // Mapeamento com plano não permitido (free) → null, sem cair no produto.
  const forbidden = await resolveCaktoPlan(
    { productId: 'prod-1', offerId: 'off-free' },
    lookupWith({
      'offer:off-free': { planCode: 'free' },
      'product:prod-1': { planCode: 'pro' },
    }),
  )
  assert.equal(forbidden, null)

  // Sem ids → null.
  assert.equal(await resolveCaktoPlan({ productId: null, offerId: null }, lookupWith({})), null)
})
