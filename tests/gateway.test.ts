import test from 'node:test'
import assert from 'node:assert/strict'

test('gateway dev: roteia /api para a API e demais paths para o front', async () => {
  const gw = await import('../scripts/dev-gateway.mjs')

  assert.equal(gw.classifyGatewayTarget('/api'), 'api')
  assert.equal(gw.classifyGatewayTarget('/api/v1/payments/webhooks/cakto'), 'api')
  assert.equal(gw.classifyGatewayTarget('/api/v1/social-accounts/webhooks/meta'), 'api')
  assert.equal(gw.classifyGatewayTarget('/'), 'front')
  assert.equal(gw.classifyGatewayTarget('/contas?oauth=abc'), 'front')
  assert.equal(gw.classifyGatewayTarget('/assets/app.js'), 'front')
  assert.equal(gw.classifyGatewayTarget(undefined), 'front')

  const config = gw.gatewayConfig({
    GATEWAY_PORT: '3123',
    API_TARGET: 'http://localhost:2222',
    FRONT_TARGET: 'http://localhost:5173',
  })
  assert.deepEqual(config, {
    port: 3123,
    apiTarget: 'http://localhost:2222',
    frontTarget: 'http://localhost:5173',
  })

  // Sem env: defaults de exemplo (gateway configurável, sem alterar a API).
  const defaults = gw.gatewayConfig({})
  assert.equal(defaults.port, gw.DEFAULT_GATEWAY_PORT)
  assert.equal(defaults.apiTarget, 'http://localhost:2222')
  assert.equal(defaults.frontTarget, 'http://localhost:5173')
})

test('gateway dev: preserva cookies/auth e ajusta host/x-forwarded para o upstream', async () => {
  const gw = await import('../scripts/dev-gateway.mjs')

  const headers = gw.buildUpstreamHeaders(
    {
      host: 'demo.trycloudflare.com',
      cookie: 'comentou_oauth_nonce=abc',
      authorization: 'Bearer token',
      'content-type': 'application/json',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '203.0.113.10',
    },
    'http://localhost:2222',
    '127.0.0.1',
  )

  assert.equal(headers['host'], 'localhost:2222')
  assert.equal(headers['cookie'], 'comentou_oauth_nonce=abc')
  assert.equal(headers['authorization'], 'Bearer token')
  assert.equal(headers['x-forwarded-host'], 'demo.trycloudflare.com')
  assert.equal(headers['x-forwarded-proto'], 'https')
  assert.equal(headers['x-forwarded-for'], '203.0.113.10, 127.0.0.1')
})
