import test from 'node:test'
import assert from 'node:assert/strict'

process.env['ENVIRONMENT'] = 'DEVELOP'

test('accessDateKey usa o dia civil de America/Sao_Paulo', async () => {
  const { accessDateKey } = await import('../src/modules/plans/subscriptionExpirationService.ts')
  // 02:00 UTC do dia 1º ainda é 23:00 do dia 31 em São Paulo (UTC-3).
  assert.equal(accessDateKey(new Date('2026-01-01T02:00:00.000Z')), '2025-12-31')
  assert.equal(accessDateKey(new Date('2026-01-01T03:00:00.000Z')), '2026-01-01')
  assert.equal(accessDateKey(new Date('2026-12-31T23:59:59.000Z')), '2026-12-31')
  assert.equal(accessDateKey(new Date('2027-01-01T02:59:59.000Z')), '2026-12-31')
})

test('e-mail de vencimento: Gift e assinatura, hoje e já vencido, com botão para /planos', async () => {
  const { buildPlanExpiryEmailHtml } = await import('../src/helpers/email.ts')

  const today = buildPlanExpiryEmailHtml({
    name: 'Ana <script>',
    planName: 'Pro',
    expiresAt: new Date('2026-03-10T15:00:00.000Z'),
    expired: false,
    isGift: true,
    renewUrl: 'https://app.dmgo.com.br/planos',
  })
  assert.match(today, /Seu plano vence hoje/)
  assert.match(today, /Gift \(cortesia\)/)
  assert.match(today, /10\/03\/2026/)
  assert.match(today, /https:\/\/app\.dmgo\.com\.br\/planos/)
  assert.match(today, /Renovar plano/)
  assert.match(today, /reative suas automações manualmente/)
  assert.match(today, /wa\.me\/5599984082145/)
  assert.doesNotMatch(today, /<script>/)
  assert.match(today, /&lt;script&gt;/)

  const expired = buildPlanExpiryEmailHtml({
    name: 'Bruno',
    planName: 'Agência',
    expiresAt: new Date('2026-03-01T12:00:00.000Z'),
    expired: true,
    isGift: false,
    renewUrl: 'https://app.dmgo.com.br/planos',
  })
  assert.match(expired, /Seu plano venceu/)
  assert.match(expired, /assinatura/)
  assert.match(expired, /Agência/)
  assert.match(expired, /01\/03\/2026/)
})

test('subscriptionGrantsAccess: tolerância de 24h e cancelamento ao fim do período', async () => {
  const { subscriptionGrantsAccess } = await import('../src/modules/plans/planAccessService.ts')
  const now = new Date('2026-03-10T12:00:00.000Z')
  const base = {
    status: 'active',
    currentPeriodEnd: new Date('2026-03-09T13:00:00.000Z'),
    cancelAtPeriodEnd: false,
  }

  // 23h após o fim do período: ainda dentro da tolerância de 24h.
  assert.equal(subscriptionGrantsAccess(base as never, now), true)
  // 25h após o fim do período: sem acesso.
  assert.equal(
    subscriptionGrantsAccess(
      { ...base, currentPeriodEnd: new Date('2026-03-09T10:00:00.000Z') } as never,
      now,
    ),
    false,
  )
  // Cancelada com acesso até o fim do período pago: vale até o vencimento.
  assert.equal(
    subscriptionGrantsAccess(
      {
        ...base,
        status: 'canceled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: new Date('2026-03-10T13:00:00.000Z'),
      } as never,
      now,
    ),
    true,
  )
  assert.equal(
    subscriptionGrantsAccess(
      {
        ...base,
        status: 'canceled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: new Date('2026-03-10T11:00:00.000Z'),
      } as never,
      now,
    ),
    false,
  )
  assert.equal(
    subscriptionGrantsAccess({ ...base, status: 'canceled', cancelAtPeriodEnd: false } as never, now),
    false,
  )
  // Sem período ou status desconhecido: não concede acesso.
  assert.equal(subscriptionGrantsAccess({ ...base, currentPeriodEnd: null } as never, now), false)
  assert.equal(subscriptionGrantsAccess({ ...base, status: 'unpaid' } as never, now), false)
  assert.equal(subscriptionGrantsAccess(null, now), false)
})
