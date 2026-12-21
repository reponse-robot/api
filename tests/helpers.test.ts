import test from 'node:test'
import assert from 'node:assert/strict'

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

test('matriz de planos: 3 planos pagos, sem Free comercial e paywall para sem plano', async () => {
  const {
    MAX_ACTIVE_PLANS,
    PLAN_MATRIX_VERSION,
    defaultFeaturesForPlan,
    defaultMaxAccountsForPlan,
    defaultPriceForPlan,
    defaultQuotaForPlan,
    defaultResourcesForPlan,
    fillPlanResources,
    legacyPlanCodes,
    normalizePlanCode,
    planLabel,
    quotaStateFor,
    quotaUsagePercentFor,
  } = await import('../src/constants/planAccess.ts')

  assert.equal(normalizePlanCode('basic'), 'criador')
  assert.equal(normalizePlanCode('plus'), 'criador')
  assert.equal(normalizePlanCode('PRO'), 'pro')
  assert.equal(normalizePlanCode(''), 'free')
  assert.deepEqual(legacyPlanCodes('criador'), ['criador', 'basic', 'plus'])
  assert.equal(planLabel('agencia'), 'Agência')
  assert.equal(planLabel('free'), 'Sem plano')
  assert.equal(MAX_ACTIVE_PLANS, 3)
  assert.ok(PLAN_MATRIX_VERSION >= 9)

  // Sem plano (sentinela `free`) não tem cota, contas nem recursos.
  assert.equal(defaultQuotaForPlan('free'), 0)
  assert.equal(defaultMaxAccountsForPlan('free'), 0)
  assert.equal(defaultPriceForPlan('free'), 0)
  assert.equal(defaultResourcesForPlan('free').automations, false)
  assert.equal(defaultResourcesForPlan('free').socialAccounts, false)
  assert.equal(defaultResourcesForPlan('free').shortLinks, false)
  assert.equal(defaultResourcesForPlan('free').store, false)
  assert.equal(defaultResourcesForPlan('free').analytics, false)
  assert.equal(defaultResourcesForPlan('free').exportData, false)

  // 3 planos pagos: Criador / Pro / Agência (preços de validação).
  assert.equal(defaultQuotaForPlan('criador'), 3000)
  assert.equal(defaultQuotaForPlan('pro'), 15000)
  assert.equal(defaultQuotaForPlan('agencia'), 100000)
  assert.equal(defaultPriceForPlan('criador'), 29.9)
  assert.equal(defaultPriceForPlan('pro'), 69.9)
  assert.equal(defaultPriceForPlan('agencia'), 149.9)
  assert.equal(defaultMaxAccountsForPlan('criador'), 1)
  assert.equal(defaultMaxAccountsForPlan('pro'), 3)
  assert.equal(defaultMaxAccountsForPlan('agencia'), 5)

  // Matriz de recursos: entrada já opera; Pro+ libera analytics/exportação.
  // TikTok fica como recurso de roadmap (não anunciado nos planos por ora).
  assert.equal(defaultResourcesForPlan('criador').automations, true)
  assert.equal(defaultResourcesForPlan('criador').shortLinks, true)
  assert.equal(defaultResourcesForPlan('criador').store, true)
  assert.equal(defaultResourcesForPlan('criador').analytics, false)
  assert.equal(defaultResourcesForPlan('criador').exportData, false)
  assert.equal(defaultResourcesForPlan('criador').tiktokBeta, false)
  assert.equal(defaultResourcesForPlan('pro').analytics, true)
  assert.equal(defaultResourcesForPlan('pro').exportData, true)
  assert.equal(defaultResourcesForPlan('pro').tiktokBeta, false)
  assert.equal(defaultResourcesForPlan('criador').broadcasts, false)
  assert.equal(defaultResourcesForPlan('pro').broadcasts, true)
  assert.equal(defaultResourcesForPlan('agencia').broadcasts, true)
  assert.equal(defaultResourcesForPlan('free').broadcasts, false)
  assert.equal(defaultResourcesForPlan('agencia').exportData, true)

  // Alertas de cota no estilo ManyChat (70/90/100) com teto rígido.
  assert.equal(quotaStateFor(0, 5000), 'ok')
  assert.equal(quotaStateFor(3499, 5000), 'ok')
  assert.equal(quotaStateFor(3500, 5000), 'warning')
  assert.equal(quotaStateFor(4500, 5000), 'critical')
  assert.equal(quotaStateFor(5000, 5000), 'exceeded')
  assert.equal(quotaStateFor(10, 0), 'none')
  assert.equal(quotaUsagePercentFor(2500, 5000), 50)

  const filled = fillPlanResources({ analytics: true }, defaultResourcesForPlan('free'))
  assert.equal(filled.analytics, true)
  assert.equal(filled.exportData, false)
  assert.ok(defaultFeaturesForPlan('agencia').length >= 4)
  assert.equal(defaultFeaturesForPlan('free').length, 0)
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

test('e-mails usam a marca DMGo, slogan, rodapé e escapam HTML', async () => {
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
    loginUrl: 'https://app.dmgo.com.br/login',
    planLabel: 'Criador',
  })
  assert.match(credential, /ana@exemplo\.com/)
  assert.match(credential, /K9mP2xQ7!aB4/)
  assert.match(credential, /Esqueci a senha/)
  assert.match(credential, /uso único/)
  assert.match(credential, /https:\/\/app\.dmgo\.com\.br\/login/)
  assert.match(credential, /https:\/\/app\.dmgo\.com\.br\/configuracoes/)
  assert.match(credential, /DMGo Criador/)
  assert.match(credential, /Ana &lt;b&gt;Lima&lt;\/b&gt;/)
  assert.ok(!credential.includes('<b>Lima</b>'))

  const reset = buildPasswordResetEmailHtml('Ana', 'https://app.dmgo.com.br/redefinir-senha?token=abc')
  const verify = buildEmailVerificationEmailHtml('Ana', 'https://app.dmgo.com.br/validate?token=abc')
  for (const html of [credential, reset, verify]) {
    assert.match(html, /Comentou, chegou na DM\./)
    assert.match(html, /dmgo\.com\.br/)
    assert.match(html, /Este é um e-mail automático/)
  }
  assert.match(reset, /https:\/\/wa\.me\/5599984082145/)
  assert.match(reset, /WhatsApp \+55 \(99\) 98408-2145/)
  assert.match(verify, /https:\/\/wa\.me\/5599984082145/)
  assert.match(verify, /WhatsApp \+55 \(99\) 98408-2145/)
  assert.ok(!reset.includes('contato@dmgo.com.br'))
  assert.ok(!verify.includes('contato@dmgo.com.br'))
  assert.match(verify, /30 minutos/)

  const weekly = buildWeeklySummaryEmailHtml({
    name: 'Ana <b>Lima</b>',
    weekInteractions: 120,
    weekClicks: 45,
    quotaUsed: 820,
    quotaTotal: 3000,
    quotaPercent: 16.4,
    topAutomation: { name: 'Palavra <script>', count: 80 },
    appUrl: 'https://app.dmgo.com.br',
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
