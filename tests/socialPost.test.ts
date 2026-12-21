import test from 'node:test'
import assert from 'node:assert/strict'

process.env['ENVIRONMENT'] = 'DEVELOP'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('socialPostUrl: shortcodes e URLs do Instagram válidos e inválidos', async () => {
  const {
    parseInstagramShortcodeFromUrl,
    extractInstagramShortcodeFromPermalink,
    isPurePostId,
  } = await import('../src/helpers/socialPostUrl.ts')

  assert.deepEqual(parseInstagramShortcodeFromUrl('https://www.instagram.com/p/C123abc/'), {
    shortcode: 'C123abc',
    kind: 'p',
  })
  assert.deepEqual(
    parseInstagramShortcodeFromUrl('https://instagram.com/reel/ABC_123-x?igsh=abc'),
    { shortcode: 'ABC_123-x', kind: 'reel' },
  )
  assert.deepEqual(parseInstagramShortcodeFromUrl('https://www.instagram.com/tv/TvCode1/?utm_source=x'), {
    shortcode: 'TvCode1',
    kind: 'tv',
  })
  assert.deepEqual(parseInstagramShortcodeFromUrl('https://m.instagram.com/p/C123abc'), {
    shortcode: 'C123abc',
    kind: 'p',
  })
  assert.deepEqual(parseInstagramShortcodeFromUrl('https://www.instagram.com/reel/ReelCode9'), {
    shortcode: 'ReelCode9',
    kind: 'reel',
  })

  // Inválidos: host errado, path errado, protocolo, shortcode curto/caractere inválido.
  assert.equal(parseInstagramShortcodeFromUrl('https://example.com/p/C123abc/'), null)
  assert.equal(parseInstagramShortcodeFromUrl('https://www.instagram.com/stories/user/123'), null)
  assert.equal(parseInstagramShortcodeFromUrl('https://www.instagram.com/p/'), null)
  assert.equal(parseInstagramShortcodeFromUrl('https://www.instagram.com/p/ab/'), null)
  assert.equal(parseInstagramShortcodeFromUrl('https://www.instagram.com/p/ABC$123/'), null)
  assert.equal(parseInstagramShortcodeFromUrl('ftp://www.instagram.com/p/C123abc/'), null)
  assert.equal(parseInstagramShortcodeFromUrl('não é url'), null)

  assert.equal(
    extractInstagramShortcodeFromPermalink('https://www.instagram.com/reel/ReelCode9/?x=1'),
    'ReelCode9',
  )
  assert.equal(extractInstagramShortcodeFromPermalink('https://example.com/p/C123abc/'), null)

  assert.equal(isPurePostId('17890012345678901'), true)
  assert.equal(isPurePostId('123_456'), true)
  assert.equal(isPurePostId('https://www.instagram.com/p/C123abc/'), false)
  assert.equal(isPurePostId('post'), false)
  assert.equal(isPurePostId(''), false)
  assert.equal(isPurePostId('abc def 123'), false)
})

test('socialPostUrl: shortcode Instagram → media ID (fallback) e round-trip', async () => {
  const { instagramShortcodeToMediaId, instagramMediaIdToShortcode } = await import(
    '../src/helpers/socialPostUrl.ts'
  )

  // Alfabeto custom: A=0, B=1, C=2, ...; BA = 1*64+0 = 64; BB = 65.
  assert.equal(instagramShortcodeToMediaId('A'), '0')
  assert.equal(instagramShortcodeToMediaId('B'), '1')
  assert.equal(instagramShortcodeToMediaId('C'), '2')
  assert.equal(instagramShortcodeToMediaId('BA'), '64')
  assert.equal(instagramShortcodeToMediaId('BB'), '65')
  assert.equal(instagramShortcodeToMediaId('__'), '4095')
  assert.equal(instagramShortcodeToMediaId('C123*'), null)
  assert.equal(instagramShortcodeToMediaId(''), null)

  // Consistência/round-trip com IDs numéricos (algoritmo é fallback documentado).
  for (const mediaId of ['0', '1', '63', '64', '17890012345678901', '3141592653589793238']) {
    const shortcode = instagramMediaIdToShortcode(mediaId)
    assert.ok(shortcode)
    assert.equal(instagramShortcodeToMediaId(shortcode), mediaId)
  }
  assert.equal(instagramMediaIdToShortcode('nao-numerico'), null)
})

test('socialPostUrl: URLs do Facebook e composição de post ID', async () => {
  const { parseFacebookPostUrl, resolveFacebookPostId } = await import(
    '../src/helpers/socialPostUrl.ts'
  )

  assert.deepEqual(parseFacebookPostUrl('https://www.facebook.com/123456789/posts/987654321'), {
    kind: 'posts',
    rawPostId: '987654321',
    pageId: null,
  })
  assert.deepEqual(parseFacebookPostUrl('https://facebook.com/posts/123_456/'), {
    kind: 'posts',
    rawPostId: '123_456',
    pageId: null,
  })
  assert.deepEqual(
    parseFacebookPostUrl('https://www.facebook.com/permalink.php?story_fbid=999&id=123'),
    { kind: 'permalink', rawPostId: '999', pageId: '123' },
  )
  assert.deepEqual(parseFacebookPostUrl('https://m.facebook.com/photo.php?fbid=555'), {
    kind: 'photo',
    rawPostId: '555',
    pageId: null,
  })
  assert.equal(parseFacebookPostUrl('https://example.com/posts/123'), null)
  assert.equal(parseFacebookPostUrl('https://www.facebook.com/stories/123'), null)
  assert.equal(parseFacebookPostUrl('https://www.facebook.com/posts/'), null)
  assert.equal(parseFacebookPostUrl('https://www.facebook.com/permalink.php?story_fbid='), null)

  // Composite já existente é mantido.
  assert.equal(
    resolveFacebookPostId({ kind: 'posts', rawPostId: '123_456', pageId: null }, 'page-1'),
    '123_456',
  )
  // Numérico curto combina com o externalId da conta.
  assert.equal(
    resolveFacebookPostId({ kind: 'posts', rawPostId: '999', pageId: null }, '123'),
    '123_999',
  )
  // permalink.php usa o `id` da página da URL.
  assert.equal(
    resolveFacebookPostId({ kind: 'permalink', rawPostId: '999', pageId: '777' }, '123'),
    '777_999',
  )
  // Sem pageId disponível, mantém o ID bruto.
  assert.equal(
    resolveFacebookPostId({ kind: 'photo', rawPostId: '555', pageId: null }, null),
    '555',
  )
  assert.equal(resolveFacebookPostId(null, '123'), null)
})

test('metaPosts: parse das respostas do Graph (Instagram media e Facebook posts)', async () => {
  const { parseInstagramMediaItem, parseFacebookPostItem } = await import(
    '../src/providers/metaPosts.ts'
  )

  assert.deepEqual(
    parseInstagramMediaItem({
      id: '17890012345678901',
      caption: 'Oi mundo',
      media_type: 'IMAGE',
      permalink: 'https://www.instagram.com/p/C123abc/',
      thumbnail_url: 'https://cdn.example/thumb.jpg',
      timestamp: '2026-12-01T10:00:00+0000',
    }),
    {
      id: '17890012345678901',
      caption: 'Oi mundo',
      mediaType: 'IMAGE',
      permalink: 'https://www.instagram.com/p/C123abc/',
      thumbnailUrl: 'https://cdn.example/thumb.jpg',
      timestamp: '2026-12-01T10:00:00+0000',
    },
  )
  assert.equal(parseInstagramMediaItem({ id: '1', caption: '   ' })?.caption, null)
  assert.equal(parseInstagramMediaItem({ caption: 'sem id' }), null)
  assert.equal(parseInstagramMediaItem('nope'), null)

  assert.deepEqual(
    parseFacebookPostItem({
      id: 'page-1_999',
      message: 'Mensagem do post',
      permalink_url: 'https://www.facebook.com/page/posts/999',
      created_time: '2026-12-02T12:00:00+0000',
    }),
    {
      id: 'page-1_999',
      caption: 'Mensagem do post',
      mediaType: null,
      permalink: 'https://www.facebook.com/page/posts/999',
      thumbnailUrl: null,
      timestamp: '2026-12-02T12:00:00+0000',
    },
  )
  assert.equal(parseFacebookPostItem({ message: 'sem id' }), null)
})

test('metaPosts: fetchAccountPosts chama os endpoints/campos certos e sanitiza erros', async () => {
  const { fetchAccountPosts, MetaPostsError } = await import('../src/providers/metaPosts.ts')

  const seen: URL[] = []
  const instagram = await fetchAccountPosts({
    platform: 'INSTAGRAM',
    externalId: 'ig-1',
    accessToken: 'token-secreto',
    limit: 999,
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: async (input) => {
      seen.push(new URL(input))
      return jsonResponse({
        data: [
          {
            id: '1789',
            caption: 'Legenda',
            media_type: 'VIDEO',
            permalink: 'https://www.instagram.com/reel/ReelCode9/',
            thumbnail_url: 'https://cdn.example/t.jpg',
            timestamp: '2026-12-01T10:00:00+0000',
          },
        ],
      })
    },
  })
  assert.equal(instagram.platform, 'INSTAGRAM')
  assert.equal(instagram.posts[0]?.id, '1789')
  assert.equal(instagram.posts[0]?.mediaType, 'VIDEO')
  assert.equal(seen[0]?.pathname, '/v21.0/ig-1/media')
  assert.equal(
    seen[0]?.searchParams.get('fields'),
    'id,caption,media_type,permalink,thumbnail_url,timestamp',
  )
  assert.equal(seen[0]?.searchParams.get('limit'), '50')
  assert.equal(seen[0]?.searchParams.get('access_token'), 'token-secreto')

  const fbSeen: URL[] = []
  const facebook = await fetchAccountPosts({
    platform: 'FACEBOOK',
    externalId: 'page-1',
    accessToken: 'token-fb',
    limit: 0,
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: async (input) => {
      fbSeen.push(new URL(input))
      return jsonResponse({
        data: [
          {
            id: 'page-1_999',
            message: 'Oi FB',
            permalink_url: 'https://www.facebook.com/page/posts/999',
            created_time: '2026-12-02T12:00:00+0000',
          },
        ],
      })
    },
  })
  assert.equal(facebook.platform, 'FACEBOOK')
  assert.equal(facebook.posts[0]?.caption, 'Oi FB')
  assert.equal(facebook.posts[0]?.mediaType, null)
  assert.equal(facebook.posts[0]?.thumbnailUrl, null)
  assert.equal(fbSeen[0]?.pathname, '/v21.0/page-1/posts')
  assert.equal(fbSeen[0]?.searchParams.get('fields'), 'id,message,permalink_url,created_time')
  assert.equal(fbSeen[0]?.searchParams.get('limit'), '1')

  await assert.rejects(
    () =>
      fetchAccountPosts({
        platform: 'INSTAGRAM',
        externalId: 'ig-1',
        accessToken: 'token-super-secreto',
        version: 'v21.0',
        baseUrl: 'https://graph.facebook.com',
        fetchImpl: async () =>
          jsonResponse(
            { error: { message: 'Invalid OAuth access token token-super-secreto', code: 190 } },
            401,
          ),
      }),
    (error: unknown) => {
      assert.ok(error instanceof MetaPostsError)
      assert.equal(error.code, 'META_POSTS_FETCH_FAILED')
      assert.equal(error.httpStatus, 401)
      assert.ok(!error.message.includes('token-super-secreto'))
      return true
    },
  )

  await assert.rejects(
    () =>
      fetchAccountPosts({
        platform: 'FACEBOOK',
        externalId: 'page-1',
        accessToken: 'token-secreto',
        fetchImpl: async () => {
          throw new Error('network down')
        },
      }),
    (error: unknown) => error instanceof MetaPostsError && !error.message.includes('token-secreto'),
  )
})

test('resolveSocialPost: ID puro e Instagram (permalink e fallback de shortcode)', async () => {
  const { resolveSocialPost, SocialPostResolveError } = await import(
    '../src/providers/metaPosts.ts'
  )
  const { instagramShortcodeToMediaId } = await import('../src/helpers/socialPostUrl.ts')

  // ID puro: retorna direto sem chamar a Meta.
  let idCalls = 0
  const byId = await resolveSocialPost({
    platform: 'INSTAGRAM',
    accountExternalId: 'ig-1',
    accessToken: 'tok',
    url: ' 17890012345678901 ',
    fetchImpl: async () => {
      idCalls += 1
      return jsonResponse({})
    },
  })
  assert.deepEqual(byId, { postId: '17890012345678901', matchedBy: 'id' })
  assert.equal(idCalls, 0)

  // a) Casa pelo permalink dos posts recentes.
  const permalinkCalls: URL[] = []
  const byPermalink = await resolveSocialPost({
    platform: 'INSTAGRAM',
    accountExternalId: 'ig-1',
    accessToken: 'token-secreto',
    url: 'https://www.instagram.com/p/C123abc/?igsh=xyz',
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: async (input) => {
      permalinkCalls.push(new URL(input))
      return jsonResponse({
        data: [
          { id: '1789', permalink: 'https://www.instagram.com/reel/Outro123/' },
          {
            id: '1790',
            permalink: 'https://www.instagram.com/p/C123abc/',
            caption: 'Legenda do post',
            media_type: 'IMAGE',
            timestamp: '2026-12-01T10:00:00+0000',
          },
        ],
      })
    },
  })
  assert.equal(permalinkCalls.length, 1)
  assert.equal(permalinkCalls[0]?.pathname, '/v21.0/ig-1/media')
  assert.equal(permalinkCalls[0]?.searchParams.get('limit'), '100')
  assert.equal(byPermalink.postId, '1790')
  assert.equal(byPermalink.matchedBy, 'permalink')
  assert.equal(byPermalink.caption, 'Legenda do post')
  assert.equal(byPermalink.permalink, 'https://www.instagram.com/p/C123abc/')

  // b) Sem correspondência: shortcode → media ID + validação GET /{id}.
  const mediaId = instagramShortcodeToMediaId('C123abc')
  assert.ok(mediaId)
  const fallbackCalls: URL[] = []
  const byShortcode = await resolveSocialPost({
    platform: 'INSTAGRAM',
    accountExternalId: 'ig-1',
    accessToken: 'token-secreto',
    url: 'https://www.instagram.com/p/C123abc/',
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: async (input) => {
      const url = new URL(input)
      fallbackCalls.push(url)
      if (url.pathname.endsWith('/ig-1/media')) return jsonResponse({ data: [] })
      return jsonResponse({ id: mediaId, permalink: 'https://www.instagram.com/p/C123abc/' })
    },
  })
  assert.equal(fallbackCalls.length, 2)
  assert.equal(fallbackCalls[1]?.pathname, `/v21.0/${mediaId}`)
  assert.equal(fallbackCalls[1]?.searchParams.get('fields'), 'id,permalink')
  assert.equal(byShortcode.postId, mediaId)
  assert.equal(byShortcode.matchedBy, 'shortcode')
  assert.equal(byShortcode.permalink, 'https://www.instagram.com/p/C123abc/')

  // Fallback com validação 404 → 422 POST_NOT_FOUND sanitizado.
  await assert.rejects(
    () =>
      resolveSocialPost({
        platform: 'INSTAGRAM',
        accountExternalId: 'ig-1',
        accessToken: 'token-secreto',
        url: 'https://www.instagram.com/p/C123abc/',
        version: 'v21.0',
        baseUrl: 'https://graph.facebook.com',
        fetchImpl: async (input) => {
          if (new URL(input).pathname.endsWith('/ig-1/media')) return jsonResponse({ data: [] })
          return jsonResponse({ error: { message: 'not found token-secreto', code: 100 } }, 404)
        },
      }),
    (error: unknown) => {
      assert.ok(error instanceof SocialPostResolveError)
      assert.equal(error.status, 422)
      assert.equal(error.code, 'POST_NOT_FOUND')
      assert.ok(!error.message.includes('token-secreto'))
      return true
    },
  )

  // URL inválida → 400 INVALID_POST_URL sem chamar a Meta.
  let invalidCalls = 0
  await assert.rejects(
    () =>
      resolveSocialPost({
        platform: 'INSTAGRAM',
        accountExternalId: 'ig-1',
        accessToken: 'tok',
        url: 'https://www.instagram.com/stories/user/123',
        fetchImpl: async () => {
          invalidCalls += 1
          return jsonResponse({})
        },
      }),
    (error: unknown) =>
      error instanceof SocialPostResolveError &&
      error.status === 400 &&
      error.code === 'INVALID_POST_URL',
  )
  assert.equal(invalidCalls, 0)
})

test('resolveSocialPost: Facebook casa permalink/ID e usa fallback combinado quando API falha', async () => {
  const { resolveSocialPost, SocialPostResolveError } = await import(
    '../src/providers/metaPosts.ts'
  )

  // Casa por ID/permalink nos posts recentes.
  const matched = await resolveSocialPost({
    platform: 'FACEBOOK',
    accountExternalId: 'page-1',
    accessToken: 'token-fb',
    url: 'https://www.facebook.com/page/posts/999',
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: async (input) => {
      assert.equal(new URL(input).pathname, '/v21.0/page-1/posts')
      return jsonResponse({
        data: [
          {
            id: 'page-1_999',
            message: 'Post antigo',
            permalink_url: 'https://www.facebook.com/page/posts/999',
            created_time: '2026-12-02T12:00:00+0000',
          },
        ],
      })
    },
  })
  assert.equal(matched.postId, 'page-1_999')
  assert.equal(matched.matchedBy, 'permalink')
  assert.equal(matched.caption, 'Post antigo')

  // API do Facebook falha (sem permissão): não quebra; devolve ID combinado.
  const fallback = await resolveSocialPost({
    platform: 'FACEBOOK',
    accountExternalId: '123',
    accessToken: 'token-fb',
    url: 'https://www.facebook.com/permalink.php?story_fbid=555&id=123',
    version: 'v21.0',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: async () => jsonResponse({ error: { message: 'permission', code: 200 } }, 403),
  })
  assert.deepEqual(fallback, { postId: '123_555', matchedBy: 'url' })

  // Link não reconhecido → 400.
  await assert.rejects(
    () =>
      resolveSocialPost({
        platform: 'FACEBOOK',
        accountExternalId: '123',
        accessToken: 'tok',
        url: 'https://www.facebook.com/stories/1',
      }),
    (error: unknown) =>
      error instanceof SocialPostResolveError &&
      error.status === 400 &&
      error.code === 'INVALID_POST_URL',
  )
})
