import test from 'node:test'
import assert from 'node:assert/strict'
import type { MetaOAuthConfig, MetaOAuthFetch } from '../src/providers/metaOAuth.ts'

process.env['ENVIRONMENT'] = 'DEVELOP'

function fakeFetch(handler: (url: URL) => Response | Promise<Response>): MetaOAuthFetch {
  return async (input) => handler(new URL(input))
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('oauthState assina e valida payload com expiração e nonce', async () => {
  const { signOAuthState, verifyOAuthState } = await import('../src/helpers/oauthState.ts')
  const secret = 'segredo-de-teste'
  const now = 1_800_000_000_000

  const state = signOAuthState('user-1', { secret, now, ttlMs: 60_000 })
  const first = verifyOAuthState(state, { secret, now: now + 1_000 })
  assert.ok(first)
  assert.equal(first.userId, 'user-1')
  assert.equal(first.exp, now + 60_000)
  assert.ok(first.nonce.length >= 16)

  // Nonce aleatório: duas assinaturas seguidas são diferentes.
  const second = verifyOAuthState(signOAuthState('user-1', { secret, now, ttlMs: 60_000 }), { secret, now })
  assert.ok(second)
  assert.notEqual(second.nonce, first.nonce)

  // Expirado.
  assert.equal(verifyOAuthState(state, { secret, now: now + 60_000 }), null)
  assert.equal(verifyOAuthState(state, { secret, now: now + 999_999 }), null)

  // Segredo errado.
  assert.equal(verifyOAuthState(state, { secret: 'outro-segredo', now }), null)
})

test('oauthState rejeita payload adulterado, assinatura adulterada e formato inválido', async () => {
  const { signOAuthState, verifyOAuthState } = await import('../src/helpers/oauthState.ts')
  const secret = 'segredo-de-teste'
  const now = 1_800_000_000_000
  const state = signOAuthState('user-1', { secret, now, ttlMs: 60_000 })
  const [payloadB64, signature] = state.split('.')
  assert.ok(payloadB64 && signature)

  // Troca o userId mantendo a assinatura original.
  const forgedPayload = Buffer.from(JSON.stringify({ userId: 'user-2', nonce: 'x', exp: now + 60_000 })).toString(
    'base64url',
  )
  assert.equal(verifyOAuthState(`${forgedPayload}.${signature}`, { secret, now }), null)

  // Assinatura alterada.
  const badSignature = `${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`
  assert.equal(verifyOAuthState(`${payloadB64}.${badSignature}`, { secret, now }), null)

  for (const malformed of ['', 'abc', 'a.b.c', '.assinatura', 'payload.', 'nao-base64.assinatura']) {
    assert.equal(verifyOAuthState(malformed, { secret, now }), null)
  }
})

test('buildOAuthUrl prioriza config_id e usa scope como fallback', async () => {
  const { buildOAuthUrl } = await import('../src/providers/metaOAuth.ts')
  const base = {
    appId: '123456',
    redirectUri: 'https://api.exemplo.com/api/v1/social-accounts/oauth/callback',
    state: 'state-assinado',
    version: 'v21.0',
    scopes: 'pages_show_list, instagram_basic ,, business_management',
  }

  const withConfig = new URL(buildOAuthUrl({ ...base, configId: 'config-99' }))
  assert.equal(withConfig.origin, 'https://www.facebook.com')
  assert.equal(withConfig.pathname, '/v21.0/dialog/oauth')
  assert.equal(withConfig.searchParams.get('client_id'), '123456')
  assert.equal(withConfig.searchParams.get('redirect_uri'), base.redirectUri)
  assert.equal(withConfig.searchParams.get('state'), 'state-assinado')
  assert.equal(withConfig.searchParams.get('response_type'), 'code')
  assert.equal(withConfig.searchParams.get('config_id'), 'config-99')
  assert.equal(withConfig.searchParams.has('scope'), false)

  const withScopes = new URL(buildOAuthUrl({ ...base, configId: '  ' }))
  assert.equal(withScopes.searchParams.has('config_id'), false)
  assert.equal(withScopes.searchParams.get('scope'), 'pages_show_list,instagram_basic,business_management')
})

test('getMetaOAuthStatus informa disponibilidade sem expor segredos', async () => {
  const { getMetaOAuthStatus } = await import('../src/providers/metaOAuth.ts')
  const base: MetaOAuthConfig = {
    appId: 'app',
    appSecret: 'secret',
    redirectUri: 'https://api.exemplo.com/api/v1/social-accounts/oauth/callback',
    configId: 'cfg',
    scopes: '',
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    dialogBaseUrl: 'https://www.facebook.com',
  }

  assert.deepEqual(getMetaOAuthStatus(base), { enabled: true, hasConfigId: true, missing: [] })
  assert.deepEqual(getMetaOAuthStatus({ ...base, configId: '', scopes: 'instagram_basic' }), {
    enabled: true,
    hasConfigId: false,
    missing: [],
  })
  assert.deepEqual(getMetaOAuthStatus({ ...base, configId: '', scopes: '' }), {
    enabled: false,
    hasConfigId: false,
    missing: ['META_LOGIN_CONFIG_ID/META_OAUTH_SCOPES'],
  })
  assert.deepEqual(getMetaOAuthStatus({ ...base, appId: '', appSecret: '' }), {
    enabled: false,
    hasConfigId: true,
    missing: ['META_APP_ID', 'META_APP_SECRET'],
  })
})

test('normalizeMetaCandidates gera candidatos de Página e Instagram sem duplicar', async () => {
  const { normalizeMetaCandidates } = await import('../src/providers/metaOAuth.ts')
  const expires = new Date('2027-01-01T00:00:00.000Z')

  const candidates = normalizeMetaCandidates({
    tokenExpiresAt: expires,
    pages: [
      {
        id: 'page-1',
        name: 'Loja da Ana',
        accessToken: 'page-token-1',
        instagram: { id: 'ig-1', username: 'lojadaana', name: 'Loja da Ana', accessToken: '' },
      },
      {
        id: 'page-2',
        name: 'Página sem IG',
        accessToken: 'page-token-2',
        instagram: null,
      },
      {
        id: 'page-3',
        name: 'Sem token',
        accessToken: '',
        instagram: { id: 'ig-3', username: '', name: 'IG fallback', accessToken: 'ig-token-3' },
      },
    ],
    instagramAccounts: [
      { id: 'ig-1', username: 'lojadaana', name: 'Loja da Ana', accessToken: 'ig-token-duplicado' },
      { id: 'ig-2', username: '@conta.unified', name: '', accessToken: 'ig-token-2' },
      { id: 'ig-4', username: 'sem.token', name: 'Sem token', accessToken: '' },
    ],
  })

  assert.deepEqual(
    candidates.map((candidate) => candidate.key),
    ['FACEBOOK:page-1', 'INSTAGRAM:ig-1', 'FACEBOOK:page-2', 'INSTAGRAM:ig-3', 'INSTAGRAM:ig-2'],
  )

  const page = candidates[0]
  assert.ok(page)
  assert.equal(page.platform, 'FACEBOOK')
  assert.equal(page.externalId, 'page-1')
  assert.equal(page.username, 'Loja da Ana')
  assert.equal(page.accessToken, 'page-token-1')
  assert.equal(page.pageId, 'page-1')
  assert.equal(page.pageName, 'Loja da Ana')
  assert.deepEqual(page.metadata, {
    source: 'oauth',
    oauth: true,
    pageId: 'page-1',
    pageName: 'Loja da Ana',
  })
  assert.equal(page.tokenExpiresAt, expires)

  // IG vinculado usa o token da Página (não o token avulso do fallback).
  const linkedIg = candidates[1]
  assert.ok(linkedIg)
  assert.equal(linkedIg.platform, 'INSTAGRAM')
  assert.equal(linkedIg.externalId, 'ig-1')
  assert.equal(linkedIg.username, 'lojadaana')
  assert.equal(linkedIg.accessToken, 'page-token-1')
  assert.equal(linkedIg.pageId, 'page-1')
  assert.deepEqual(linkedIg.metadata, {
    source: 'oauth',
    oauth: true,
    pageId: 'page-1',
    pageName: 'Loja da Ana',
    instagramBusinessId: 'ig-1',
  })

  // Página sem token não vira conta FACEBOOK, mas o IG com token próprio vira.
  const igFromPage = candidates[3]
  assert.ok(igFromPage)
  assert.equal(igFromPage.username, 'IG fallback')
  assert.equal(igFromPage.accessToken, 'ig-token-3')

  // Conta do fallback Unified Login sem Página.
  const standalone = candidates[4]
  assert.ok(standalone)
  assert.equal(standalone.username, 'conta.unified')
  assert.equal(standalone.name, 'conta.unified')
  assert.equal(standalone.pageId, null)
  assert.equal(standalone.accessToken, 'ig-token-2')
  assert.equal(standalone.metadata['instagramBusinessId'], 'ig-2')
})

test('exchangeCodeForToken troca code por token e não vaza segredo nos erros', async () => {
  const { MetaOAuthError, exchangeCodeForToken } = await import('../src/providers/metaOAuth.ts')
  const seen: URL[] = []
  const ok = await exchangeCodeForToken({
    code: 'codigo-123',
    appId: 'app-1',
    appSecret: 'segredo-super-secreto',
    redirectUri: 'https://api.exemplo.com/cb',
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: fakeFetch((url) => {
      seen.push(url)
      return jsonResponse({ access_token: 'token-curto', token_type: 'bearer', expires_in: 3600 })
    }),
  })
  assert.equal(ok.accessToken, 'token-curto')
  assert.equal(ok.expiresIn, 3600)
  const called = seen[0]
  assert.ok(called)
  assert.equal(called.pathname, '/v21.0/oauth/access_token')
  assert.equal(called.searchParams.get('code'), 'codigo-123')
  assert.equal(called.searchParams.get('client_id'), 'app-1')
  assert.equal(called.searchParams.get('client_secret'), 'segredo-super-secreto')
  assert.equal(called.searchParams.get('redirect_uri'), 'https://api.exemplo.com/cb')

  // Erro da Meta: mensagem amigável, sem segredo/code, com status e código Meta.
  await assert.rejects(
    () =>
      exchangeCodeForToken({
        code: 'codigo-secreto',
        appId: 'app-1',
        appSecret: 'segredo-super-secreto',
        redirectUri: 'https://api.exemplo.com/cb',
        fetchImpl: fakeFetch(() =>
          jsonResponse({ error: { message: 'Error validating client secret.', code: 101 } }, 400),
        ),
      }),
    (error: unknown) => {
      assert.ok(error instanceof MetaOAuthError)
      assert.equal(error.step, 'token_exchange')
      assert.equal(error.httpStatus, 400)
      assert.equal(error.metaCode, 101)
      assert.ok(!error.message.includes('segredo-super-secreto'))
      assert.ok(!error.message.includes('codigo-secreto'))
      assert.ok(!error.message.includes('Error validating'))
      return true
    },
  )

  await assert.rejects(
    () =>
      exchangeCodeForToken({
        code: 'c',
        appId: 'a',
        appSecret: 's',
        redirectUri: 'https://api.exemplo.com/cb',
        fetchImpl: async () => {
          throw new Error('network down')
        },
      }),
    (error: unknown) => error instanceof MetaOAuthError && error.step === 'token_exchange',
  )

  await assert.rejects(
    () =>
      exchangeCodeForToken({
        code: 'c',
        appId: 'a',
        appSecret: 's',
        redirectUri: 'https://api.exemplo.com/cb',
        fetchImpl: fakeFetch(() => jsonResponse({ token_type: 'bearer' })),
      }),
    (error: unknown) => error instanceof MetaOAuthError,
  )
})

test('exchangeForLongLivedToken calcula expiração e trata erro sem vazar token', async () => {
  const { MetaOAuthError, exchangeForLongLivedToken } = await import('../src/providers/metaOAuth.ts')
  const now = 1_800_000_000_000
  let calledUrl: URL | null = null
  const result = await exchangeForLongLivedToken({
    accessToken: 'token-curto',
    appId: 'app-1',
    appSecret: 'segredo',
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    now,
    fetchImpl: fakeFetch((url) => {
      calledUrl = url
      return jsonResponse({ access_token: 'token-longo', expires_in: 5_184_000 })
    }),
  })
  assert.equal(result.accessToken, 'token-longo')
  assert.equal(result.expiresIn, 5_184_000)
  assert.equal(result.expiresAt?.getTime(), now + 5_184_000 * 1000)
  assert.ok(calledUrl)
  assert.equal((calledUrl as URL).searchParams.get('grant_type'), 'fb_exchange_token')
  assert.equal((calledUrl as URL).searchParams.get('fb_exchange_token'), 'token-curto')

  await assert.rejects(
    () =>
      exchangeForLongLivedToken({
        accessToken: 'token-secreto-curto',
        appId: 'app-1',
        appSecret: 'segredo-secreto',
        fetchImpl: fakeFetch(() => jsonResponse({ error: { code: 190 } }, 400)),
      }),
    (error: unknown) => {
      assert.ok(error instanceof MetaOAuthError)
      assert.equal(error.step, 'long_lived_token')
      assert.equal(error.metaCode, 190)
      assert.ok(!error.message.includes('token-secreto-curto'))
      assert.ok(!error.message.includes('segredo-secreto'))
      return true
    },
  )
})

test('discoverMetaAssets ignora falha do fallback Instagram e normaliza Páginas', async () => {
  const { MetaOAuthError, discoverMetaAssets } = await import('../src/providers/metaOAuth.ts')
  const requested: string[] = []
  const candidates = await discoverMetaAssets('token-usuario', {
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    tokenExpiresAt: null,
    fetchImpl: fakeFetch((url) => {
      requested.push(url.pathname)
      if (url.pathname.endsWith('/me/accounts')) {
        assert.equal(url.searchParams.get('limit'), '100')
        assert.equal(url.searchParams.get('fields'), 'id,name,access_token,instagram_business_account{id,username,name}')
        return jsonResponse({
          data: [
            {
              id: 'page-10',
              name: 'Página Dez',
              access_token: 'page-token',
              instagram_business_account: { id: 'ig-10', username: 'ig.dez' },
            },
          ],
        })
      }
      if (url.pathname.endsWith('/me/instagram_accounts')) {
        return jsonResponse({ error: { message: 'not found', code: 100 } }, 404)
      }
      return jsonResponse({}, 404)
    }),
  })

  assert.deepEqual(requested.sort(), ['/v21.0/me/accounts', '/v21.0/me/instagram_accounts'])
  assert.deepEqual(
    candidates.map((candidate) => `${candidate.platform}:${candidate.externalId}`),
    ['FACEBOOK:page-10', 'INSTAGRAM:ig-10'],
  )
  const ig = candidates[1]
  assert.ok(ig)
  assert.equal(ig.name, 'ig.dez')
  assert.equal(ig.username, 'ig.dez')

  // Falha em /me/accounts vira erro tratado (sem token na mensagem).
  await assert.rejects(
    () =>
      discoverMetaAssets('token-super-secreto', {
        fetchImpl: fakeFetch((url) => {
          if (url.pathname.endsWith('/me/accounts')) {
            return jsonResponse({ error: { message: 'Invalid OAuth access token token-super-secreto', code: 190 } }, 401)
          }
          return jsonResponse({}, 404)
        }),
      }),
    (error: unknown) => {
      assert.ok(error instanceof MetaOAuthError)
      assert.equal(error.step, 'list_pages')
      assert.equal(error.metaCode, 190)
      assert.ok(!error.message.includes('token-super-secreto'))
      return true
    },
  )
})

test('fetchMetaPages pagina apenas em URLs confiáveis do mesmo host', async () => {
  const { fetchMetaPages } = await import('../src/providers/metaOAuth.ts')
  const calls: string[] = []
  const pages = await fetchMetaPages('token', {
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: fakeFetch((url) => {
      calls.push(url.toString())
      if (url.searchParams.get('after') === 'cursor-2') {
        return jsonResponse({ data: [{ id: 'page-2', name: 'Dois', access_token: 'tok-2' }] })
      }
      return jsonResponse({
        data: [{ id: 'page-1', name: 'Um', access_token: 'tok-1' }],
        paging: {
          next: 'https://graph.facebook.com/v21.0/me/accounts?after=cursor-2&access_token=token',
        },
      })
    }),
  })
  assert.equal(calls.length, 2)
  assert.deepEqual(
    pages.map((page) => page.id),
    ['page-1', 'page-2'],
  )

  // Próxima página em outro host é ignorada (não vaza o token).
  const evilCalls: string[] = []
  const only = await fetchMetaPages('token', {
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: fakeFetch((url) => {
      evilCalls.push(url.toString())
      return jsonResponse({
        data: [{ id: 'page-1', name: 'Um', access_token: 'tok-1' }],
        paging: { next: 'https://atacante.exemplo/roubar?access_token=token' },
      })
    }),
  })
  assert.equal(evilCalls.length, 1)
  assert.equal(only.length, 1)
})

test('createOAuthState vincula nonce ao state e calcula Max-Age do cookie', async () => {
  const { createOAuthState, signOAuthState, verifyOAuthState } = await import('../src/helpers/oauthState.ts')
  const secret = 'segredo-de-teste'
  const now = 1_800_000_000_000

  const created = createOAuthState('user-7', { secret, now, ttlMs: 90_000 })
  assert.equal(created.maxAgeSeconds, 90)
  assert.ok(created.nonce.length >= 32)
  const verified = verifyOAuthState(created.state, { secret, now: now + 1_000 })
  assert.ok(verified)
  assert.equal(verified.userId, 'user-7')
  assert.equal(verified.nonce, created.nonce)
  assert.equal(verified.exp, now + 90_000)

  // Nonce explícito é preservado (usado para casar com o cookie no start).
  const fixed = signOAuthState('user-7', { secret, now, ttlMs: 30_000, nonce: 'nonce-fixo' })
  assert.equal(verifyOAuthState(fixed, { secret, now })?.nonce, 'nonce-fixo')

  // Cada chamada gera nonce novo (uso único).
  const other = createOAuthState('user-7', { secret, now, ttlMs: 90_000 })
  assert.notEqual(other.nonce, created.nonce)
  assert.notEqual(other.state, created.state)
})

test('cookie de nonce: atributos HttpOnly/SameSite=Lax/Path/Max-Age/Secure e limpeza', async () => {
  const {
    OAUTH_COOKIE_PATH,
    OAUTH_NONCE_COOKIE,
    clearOAuthNonceCookie,
    oauthNonceMatches,
    readCookie,
    serializeOAuthNonceCookie,
  } = await import('../src/helpers/oauthCookie.ts')

  assert.equal(OAUTH_COOKIE_PATH, '/api/v1/social-accounts/oauth')
  const dev = serializeOAuthNonceCookie('abc+123/==', { secure: false, maxAgeSeconds: 600 })
  assert.equal(
    dev,
    `${OAUTH_NONCE_COOKIE}=abc%2B123%2F%3D%3D; Path=/api/v1/social-accounts/oauth; Max-Age=600; HttpOnly; SameSite=Lax`,
  )
  assert.ok(!dev.includes('Secure'))

  const prod = serializeOAuthNonceCookie('nonce', { secure: true, maxAgeSeconds: 60 })
  assert.ok(prod.includes('HttpOnly'))
  assert.ok(prod.includes('SameSite=Lax'))
  assert.ok(prod.endsWith('; Secure'))

  const clearDev = clearOAuthNonceCookie({ secure: false })
  assert.match(clearDev, /^comentou_oauth_nonce=;/)
  assert.ok(clearDev.includes('Path=/api/v1/social-accounts/oauth'))
  assert.ok(clearDev.includes('Max-Age=0'))
  assert.ok(clearDev.includes('HttpOnly'))
  assert.ok(clearDev.includes('SameSite=Lax'))
  assert.ok(!clearDev.includes('Secure'))
  assert.ok(clearOAuthNonceCookie({ secure: true }).endsWith('; Secure'))

  // Leitura do header Cookie: múltiplos cookies, valor codificado e '=' interno.
  assert.equal(readCookie(`a=1; ${OAUTH_NONCE_COOKIE}=abc%2B123; b=2`, OAUTH_NONCE_COOKIE), 'abc+123')
  assert.equal(readCookie(`${OAUTH_NONCE_COOKIE}=abc=def`, OAUTH_NONCE_COOKIE), 'abc=def')
  assert.equal(readCookie('outro=1', OAUTH_NONCE_COOKIE), null)
  assert.equal(readCookie(undefined, OAUTH_NONCE_COOKIE), null)
  assert.equal(readCookie('', OAUTH_NONCE_COOKIE), null)

  // Comparação em tempo constante: só aceita nonces idênticos e não vazios.
  assert.equal(oauthNonceMatches('nonce-1', 'nonce-1'), true)
  assert.equal(oauthNonceMatches('nonce-1', 'nonce-2'), false)
  assert.equal(oauthNonceMatches('curto', 'nonce-maior'), false)
  assert.equal(oauthNonceMatches(null, 'nonce-1'), false)
  assert.equal(oauthNonceMatches('nonce-1', null), false)
  assert.equal(oauthNonceMatches('', ''), false)
})

test('normalizeOAuthErrorReason aplica allowlist de motivos', async () => {
  const { OAUTH_ERROR_REASONS, normalizeOAuthErrorReason } = await import('../src/helpers/oauthState.ts')
  for (const reason of OAUTH_ERROR_REASONS) {
    assert.equal(normalizeOAuthErrorReason(reason), reason)
  }
  assert.equal(normalizeOAuthErrorReason('access_denied'), 'access_denied')
  assert.equal(normalizeOAuthErrorReason(' access_denied '), 'access_denied')
  for (const unknown of ['', 'qualquer-coisa', '<script>', 'error_description=secret', null, undefined]) {
    assert.equal(normalizeOAuthErrorReason(unknown), 'meta_error')
  }
})

test('isValidOAuthRedirectUri e status exigem HTTPS válido em produção', async () => {
  const { getMetaOAuthStatus, isValidOAuthRedirectUri } = await import('../src/providers/metaOAuth.ts')
  const base: MetaOAuthConfig = {
    appId: 'app',
    appSecret: 'secret',
    redirectUri: 'https://api.exemplo.com/api/v1/social-accounts/oauth/callback',
    configId: 'cfg',
    scopes: '',
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    dialogBaseUrl: 'https://www.facebook.com',
  }

  assert.equal(isValidOAuthRedirectUri(base.redirectUri), true)
  assert.equal(isValidOAuthRedirectUri('http://localhost:2222/api/v1/social-accounts/oauth/callback'), true)
  assert.equal(isValidOAuthRedirectUri('http://127.0.0.1:2222/cb'), true)
  assert.equal(isValidOAuthRedirectUri('http://localhost:2222/cb', { production: true }), false)
  assert.equal(isValidOAuthRedirectUri('http://api.exemplo.com/cb'), false)
  assert.equal(isValidOAuthRedirectUri('https://api.exemplo.com/cb#frag'), false)
  assert.equal(isValidOAuthRedirectUri('nao-e-url'), false)
  assert.equal(isValidOAuthRedirectUri(''), false)

  // Em produção, redirect vazio ou HTTP localhost desabilita o OAuth sem gerar URL localhost.
  for (const redirectUri of ['', 'http://localhost:2222/cb']) {
    const status = getMetaOAuthStatus({ ...base, redirectUri }, { production: true })
    assert.equal(status.enabled, false)
    assert.deepEqual(status.missing, ['META_OAUTH_REDIRECT_URI'])
  }
  // Em desenvolvimento, localhost HTTP é aceito.
  assert.equal(
    getMetaOAuthStatus({ ...base, redirectUri: 'http://localhost:2222/cb' }, { production: false }).enabled,
    true,
  )
  assert.equal(getMetaOAuthStatus({ ...base, redirectUri: '' }, { production: false }).enabled, false)
  assert.equal(getMetaOAuthStatus(base, { production: true }).enabled, true)
})

test('planOAuthSelection separa reconexão, conta nova e conflito de outro usuário', async () => {
  const { planOAuthSelection } = await import('../src/modules/socialAccounts/socialAccountService.ts')
  const selected = [
    { key: 'FACEBOOK:page-1', platform: 'FACEBOOK' as const, externalId: 'page-1' },
    { key: 'INSTAGRAM:ig-1', platform: 'INSTAGRAM' as const, externalId: 'ig-1' },
    { key: 'FACEBOOK:page-2', platform: 'FACEBOOK' as const, externalId: 'page-2' },
  ]
  const existing = [
    { userId: 'user-1', platform: 'FACEBOOK' as const, externalId: 'page-1' },
    { userId: 'user-2', platform: 'INSTAGRAM' as const, externalId: 'ig-1' },
  ]

  const withConflict = planOAuthSelection({ selected, existing, userId: 'user-1' })
  assert.equal(withConflict.conflictKey, 'INSTAGRAM:ig-1')
  assert.deepEqual(withConflict.reconnectKeys, ['FACEBOOK:page-1'])
  assert.deepEqual(withConflict.newKeys, ['FACEBOOK:page-2'])

  const ownExisting = existing.filter((account) => account.userId === 'user-1')
  const ok = planOAuthSelection({ selected, existing: ownExisting, userId: 'user-1' })
  assert.equal(ok.conflictKey, null)
  assert.deepEqual(ok.reconnectKeys, ['FACEBOOK:page-1'])
  assert.deepEqual(ok.newKeys, ['INSTAGRAM:ig-1', 'FACEBOOK:page-2'])

  const empty = planOAuthSelection({ selected: [], existing, userId: 'user-1' })
  assert.deepEqual(empty, { conflictKey: null, reconnectKeys: [], newKeys: [] })
})

test('toRestorableSnapshot remove _id/__v e preserva o documento para rollback', async () => {
  const { toRestorableSnapshot } = await import('../src/modules/socialAccounts/socialAccountService.ts')
  const doc = {
    _id: 'mongo-id',
    __v: 0,
    id: 'uuid-1',
    userId: 'user-1',
    platform: 'INSTAGRAM',
    externalId: 'ig-1',
    username: 'loja',
    accessTokenEnc: 'v1:enc',
    refreshTokenEnc: null,
    tokenExpiresAt: null,
    isActive: true,
    healthStatus: 'connected',
    lastCheckedAt: null,
    lastError: null,
    lastWebhookAt: null,
    metadata: { oauth: true },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  }
  const snapshot = toRestorableSnapshot(doc as unknown as Parameters<typeof toRestorableSnapshot>[0])
  assert.equal(snapshot.id, 'uuid-1')
  assert.equal(snapshot.userId, 'user-1')
  assert.equal('_id' in snapshot.document, false)
  assert.equal('__v' in snapshot.document, false)
  assert.equal(snapshot.document['id'], 'uuid-1')
  assert.equal(snapshot.document['accessTokenEnc'], 'v1:enc')
  assert.deepEqual(snapshot.document['metadata'], { oauth: true })
  assert.equal(snapshot.document['username'], 'loja')
})

test('lockExpiresAt calcula prazo do lock com mínimo de 1ms', async () => {
  const { USER_LOCK_TTL_MS, lockExpiresAt } = await import('../src/modules/socialAccounts/userLockService.ts')
  assert.equal(USER_LOCK_TTL_MS, 15_000)
  assert.equal(lockExpiresAt(1_000, 15_000).getTime(), 16_000)
  assert.equal(lockExpiresAt(1_000, 0).getTime(), 1_001)
  assert.equal(lockExpiresAt(1_000, -50).getTime(), 1_001)
})
