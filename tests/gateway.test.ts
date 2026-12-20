import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port)
    })
  })
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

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


test('gateway dev (integração): proxy real encaminha /api, corpo cru, cookies, auth, redirect e front', async () => {
  const gw = await import('../scripts/dev-gateway.mjs')

  const apiServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname === '/api/redirect') {
        res.writeHead(302, { Location: '/destino?x=1' })
        res.end()
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'comentou_oauth_nonce=abc; HttpOnly; SameSite=Lax; Path=/api/v1/social-accounts/oauth',
      })
      res.end(
        JSON.stringify({
          url: req.url,
          method: req.method,
          cookie: req.headers['cookie'] ?? null,
          authorization: req.headers['authorization'] ?? null,
          forwardedHost: req.headers['x-forwarded-host'] ?? null,
          forwardedFor: req.headers['x-forwarded-for'] ?? null,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      )
    })
  })
  const frontServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(`front:${req.url}`)
  })

  const apiPort = await listen(apiServer)
  const frontPort = await listen(frontServer)
  const gatewayServer = gw.createGatewayServer({
    port: 0,
    apiTarget: `http://127.0.0.1:${apiPort}`,
    frontTarget: `http://127.0.0.1:${frontPort}`,
  })
  const gatewayPort = await listen(gatewayServer)

  try {
    const base = `http://127.0.0.1:${gatewayPort}`

    // /api → API, preserva cookie/auth/query e devolve set-cookie do upstream.
    const apiRes = await fetch(`${base}/api/hello?x=1`, {
      headers: { Cookie: 'sessao=1', Authorization: 'Bearer token-teste' },
    })
    assert.equal(apiRes.status, 200)
    const setCookie = apiRes.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /comentou_oauth_nonce=abc/)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Lax/)
    const apiBody = (await apiRes.json()) as Record<string, unknown>
    assert.equal(apiBody['url'], '/api/hello?x=1')
    assert.equal(apiBody['method'], 'GET')
    assert.equal(apiBody['cookie'], 'sessao=1')
    assert.equal(apiBody['authorization'], 'Bearer token-teste')
    assert.equal(typeof apiBody['forwardedHost'], 'string')
    assert.equal(typeof apiBody['forwardedFor'], 'string')

    // Corpo cru (webhook) chega idêntico ao upstream.
    const rawBody = '{"event":"purchase_approved","data":{"id":"ord-1"}}'
    const rawRes = await fetch(`${base}/api/v1/payments/webhooks/cakto`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    })
    assert.equal(rawRes.status, 200)
    const rawJson = (await rawRes.json()) as Record<string, unknown>
    assert.equal(rawJson['method'], 'POST')
    assert.equal(rawJson['body'], rawBody)

    // Redirect do upstream preservado (Location e status).
    const redirectRes = await fetch(`${base}/api/redirect`, { redirect: 'manual' })
    assert.equal(redirectRes.status, 302)
    assert.equal(redirectRes.headers.get('location'), '/destino?x=1')

    // Demais paths → front (Vite), incluindo query.
    const frontRes = await fetch(`${base}/contas?oauth=abc`)
    assert.equal(frontRes.status, 200)
    assert.equal(await frontRes.text(), 'front:/contas?oauth=abc')
    const rootRes = await fetch(`${base}/`)
    assert.equal(await rootRes.text(), 'front:/')
  } finally {
    await close(gatewayServer)
    await close(apiServer)
    await close(frontServer)
  }
})
