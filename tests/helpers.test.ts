import test from 'node:test'
import assert from 'node:assert/strict'

process.env['CAKTO_PRODUCT_CRIADOR_ID'] = 'prod_criador'
process.env['CAKTO_PRODUCT_PRO_ID'] = 'prod_pro'
process.env['CAKTO_PRODUCT_AGENCIA_ID'] = 'prod_agencia'
process.env['ENVIRONMENT'] = 'DEVELOP'

test('str, optStr, num e isEmail normalizam entradas', async () => {
  const { isEmail, num, optStr, str } = await import('../src/helpers/http.ts')
  assert.equal(str('  oi  '), 'oi')
  assert.equal(str(42), '')
  assert.equal(optStr('   '), null)
  assert.equal(optStr(' x '), 'x')
  assert.equal(num('12.5'), 12.5)
  assert.ok(Number.isNaN(num('abc')))
  assert.equal(isEmail('pessoa@exemplo.com'), true)
  assert.equal(isEmail('pessoa@exemplo'), false)
})

test('currentMonth e monthRange cobrem o mês em UTC', async () => {
  const { currentMonth, monthRange } = await import('../src/helpers/http.ts')
  assert.match(currentMonth(), /^\d{4}-\d{2}$/)
  const { start, end } = monthRange('2026-02')
  assert.equal(start.toISOString(), '2026-02-01T00:00:00.000Z')
  assert.equal(end.toISOString(), '2026-03-01T00:00:00.000Z')
})

test('matriz de planos normaliza legados e define quotas/recursos', async () => {
  const {
    PLAN_MATRIX_VERSION,
    defaultFeaturesForPlan,
    defaultMaxAccountsForPlan,
    defaultQuotaForPlan,
    defaultResourcesForPlan,
    fillPlanResources,
    legacyPlanCodes,
    normalizePlanCode,
    planLabel,
  } = await import('../src/constants/planAccess.ts')

  assert.equal(normalizePlanCode('basic'), 'criador')
  assert.equal(normalizePlanCode('plus'), 'criador')
  assert.equal(normalizePlanCode('PRO'), 'pro')
  assert.deepEqual(legacyPlanCodes('criador'), ['criador', 'basic', 'plus'])
  assert.equal(planLabel('agencia'), 'Agência')
  assert.ok(PLAN_MATRIX_VERSION >= 5)

  assert.equal(defaultQuotaForPlan('free'), 250)
  assert.equal(defaultQuotaForPlan('criador'), 5000)
  assert.equal(defaultQuotaForPlan('pro'), 25000)
  assert.equal(defaultQuotaForPlan('agencia'), 100000)
  assert.equal(defaultMaxAccountsForPlan('free'), 1)
  assert.equal(defaultMaxAccountsForPlan('pro'), 3)
  assert.equal(defaultMaxAccountsForPlan('agencia'), 5)

  assert.equal(defaultResourcesForPlan('free').analytics, false)
  assert.equal(defaultResourcesForPlan('free').exportData, false)
  assert.equal(defaultResourcesForPlan('criador').analytics, true)
  assert.equal(defaultResourcesForPlan('pro').tiktokBeta, true)
  assert.equal(defaultResourcesForPlan('free').store, true)

  const filled = fillPlanResources({ analytics: true }, defaultResourcesForPlan('free'))
  assert.equal(filled.analytics, true)
  assert.equal(filled.exportData, false)
  assert.ok(defaultFeaturesForPlan('agencia').length >= 4)
})

test('spintax escolhe alternativas e renderTemplate substitui variáveis', async () => {
  const { isValidSpintax, renderTemplate, resolveSpintax } = await import('../src/helpers/spintax.ts')
  assert.equal(resolveSpintax('{Oi|Olá} {amigo|amiga}', () => 0), 'Oi amigo')
  assert.equal(resolveSpintax('{Oi|Olá}', () => 0.9), 'Olá')
  assert.equal(resolveSpintax('{Oi|Olá} {{nome}}', () => 0), 'Oi {{nome}}')
  assert.equal(isValidSpintax('{Oi|Olá}'), true)
  assert.equal(isValidSpintax('{Oi|Olá'), false)

  const rendered = renderTemplate(['Oi {{nome}}, olha {{link}}'], { nome: 'Ana', link: 'https://a.co/r/x' }, () => 0)
  assert.equal(rendered, 'Oi Ana, olha https://a.co/r/x')
  const picked = renderTemplate(['A {{nome}}', 'B {{nome}}'], { nome: 'Bia' }, () => 0.99)
  assert.equal(picked, 'B Bia')
})

test('criptografia de token, hash de IP e comparação segura', async () => {
  process.env['TOKEN_ENCRYPTION_KEY'] = 'a'.repeat(64)
  const { decryptToken, encryptToken, hashIp, safeEqual, sha256 } = await import('../src/helpers/crypto.ts')

  const encrypted = encryptToken('token-secreto-da-meta')
  assert.notEqual(encrypted, 'token-secreto-da-meta')
  assert.ok(encrypted.startsWith('v1:'))
  assert.equal(decryptToken(encrypted), 'token-secreto-da-meta')
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(hashIp('203.0.113.5, 10.0.0.1'), hashIp('203.0.113.5'))
  assert.notEqual(hashIp('203.0.113.5'), hashIp('203.0.113.6'))
  assert.equal(hashIp(''), null)
  assert.equal(safeEqual('segredo', 'segredo'), true)
  assert.equal(safeEqual('segredo', 'outro'), false)
  assert.equal(safeEqual('', ''), false)
})

test('assinatura HMAC da Meta é validada em tempo constante', async () => {
  const { signMetaPayload, verifyMetaSignature } = await import('../src/helpers/signature.ts')
  const body = Buffer.from(JSON.stringify({ object: 'instagram', entry: [] }))
  const signature = signMetaPayload(body, 'app-secret')
  assert.equal(verifyMetaSignature(body, signature, 'app-secret'), true)
  assert.equal(verifyMetaSignature(body, signature, 'outro-segredo'), false)
  assert.equal(verifyMetaSignature(body, undefined, 'app-secret'), false)
  assert.equal(verifyMetaSignature(undefined, signature, 'app-secret'), false)
})

test('e-mails usam a marca Comentou, slogan, rodapé e escapam HTML', async () => {
  const {
    buildAccessCredentialsEmailHtml,
    buildEmailVerificationEmailHtml,
    buildPasswordResetEmailHtml,
    buildWeeklySummaryEmailHtml,
  } = await import('../src/helpers/email.ts')

  const credential = buildAccessCredentialsEmailHtml({
    name: 'Ana <b>Lima</b>',
    email: 'ana@exemplo.com',
    password: 'K9mP2xQ7!aB4',
    loginUrl: 'https://comentou.app.br/login',
    planLabel: 'Criador',
  })
  assert.match(credential, /ana@exemplo\.com/)
  assert.match(credential, /K9mP2xQ7!aB4/)
  assert.match(credential, /Esqueci a senha/)
  assert.match(credential, /uso único/)
  assert.match(credential, /https:\/\/comentou\.app\.br\/login/)
  assert.match(credential, /https:\/\/comentou\.app\.br\/configuracoes/)
  assert.match(credential, /Comentou Criador/)
  assert.match(credential, /Ana &lt;b&gt;Lima&lt;\/b&gt;/)
  assert.ok(!credential.includes('<b>Lima</b>'))

  const reset = buildPasswordResetEmailHtml('Ana', 'https://comentou.app.br/redefinir-senha?token=abc')
  const verify = buildEmailVerificationEmailHtml('Ana', 'https://comentou.app.br/validate?token=abc')
  for (const html of [credential, reset, verify]) {
    assert.match(html, /Comentou, chegou na DM\./)
    assert.match(html, /comentou\.app\.br/)
    assert.match(html, /Este é um e-mail automático/)
  }
  assert.match(reset, /contato@comentou\.app\.br/)
  assert.match(verify, /contato@comentou\.app\.br/)
  assert.match(verify, /30 minutos/)

  const weekly = buildWeeklySummaryEmailHtml({
    name: 'Ana <b>Lima</b>',
    weekInteractions: 120,
    weekClicks: 45,
    quotaUsed: 820,
    quotaTotal: 5000,
    quotaPercent: 16.4,
    topAutomation: { name: 'Palavra <script>', count: 80 },
    appUrl: 'https://comentou.app.br',
  })
  assert.match(weekly, /Ana &lt;b&gt;Lima&lt;\/b&gt;/)
  assert.match(weekly, /Palavra &lt;script&gt;/)
  assert.match(weekly, /16%/)
  assert.match(weekly, /120 resposta/)
  assert.ok(!weekly.includes('<script>'))
})

test('generatePassword gera senhas fortes, aleatórias e com todas as classes', async () => {
  const { generatePassword } = await import('../src/helpers/password.ts')
  const first = generatePassword()
  const second = generatePassword()
  assert.equal(first.length, 14)
  assert.notEqual(first, second)
  assert.match(first, /[A-Z]/)
  assert.match(first, /[a-z]/)
  assert.match(first, /[0-9]/)
  assert.match(first, /[!@#$%&*]/)
  assert.equal(generatePassword(4).length, 12)
})

test('adaptador da Cakto mapeia eventos e planos por produto', async () => {
  const { isCaktoPayload, normalizeCakto } = await import('../src/modules/webhooks/caktoAdapter.ts')

  const payload = {
    event: 'purchase_approved',
    data: {
      id: 'sale_1',
      customer: { email: 'Cliente@Exemplo.com', name: 'Cliente Teste' },
      product: { id: 'prod_pro' },
      subscription: { id: 'sub_1', next_payment_date: '2027-01-20T00:00:00.000Z' },
    },
  }
  assert.equal(isCaktoPayload(payload), true)
  const normalized = normalizeCakto(payload)
  assert.ok(normalized)
  assert.equal(normalized.type, 'subscription.activated')
  assert.equal(normalized.email, 'cliente@exemplo.com')
  assert.equal(normalized.plan, 'pro')
  assert.equal(normalized.eventId, 'purchase_approved:sale_1')
  assert.equal(normalized.ignored, false)

  const agencia = normalizeCakto({
    event: 'subscription_created',
    data: { id: 's2', product: { id: 'prod_agencia' }, customer: { email: 'a@b.com' } },
  })
  assert.equal(agencia?.plan, 'agencia')

  const criador = normalizeCakto({
    event: 'purchase_approved',
    data: { id: 's3', product: { id: 'prod_criador' }, customer: { email: 'a@b.com' } },
  })
  assert.equal(criador?.plan, 'criador')

  const ignored = normalizeCakto({
    event: 'checkout_abandonment',
    data: { id: 's4', product: { id: 'prod_pro' }, customer: { email: 'a@b.com' } },
  })
  assert.equal(ignored?.ignored, true)
})
