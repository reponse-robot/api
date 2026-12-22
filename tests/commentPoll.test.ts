import test from 'node:test'
import assert from 'node:assert/strict'

process.env['ENVIRONMENT'] = 'DEVELOP'
process.env['META_GRAPH_VERSION'] = 'v21.0'
process.env['META_GRAPH_ENABLED'] = 'true'
process.env['QUEUE_MAX_ATTEMPTS'] = '3'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('metaComments: parse de comentários do Instagram e Facebook', async () => {
  const { parseInstagramCommentItem, parseFacebookCommentItem } = await import(
    '../src/providers/metaComments.ts'
  )

  const ig = parseInstagramCommentItem(
    {
      id: '18183729973385243',
      text: 'Chama',
      timestamp: '2026-12-22T04:40:34+0000',
      from: { id: '1884539586297933', username: 'pedroorf' },
      username: 'pedroorf',
      parent_id: null,
    },
    '17977916757075699',
  )
  assert.ok(ig)
  assert.equal(ig.id, '18183729973385243')
  assert.equal(ig.text, 'Chama')
  assert.equal(ig.fromId, '1884539586297933')
  assert.equal(ig.fromUsername, 'pedroorf')
  assert.equal(ig.mediaId, '17977916757075699')
  assert.equal(ig.timestamp?.toISOString(), '2026-12-22T04:40:34.000Z')
  assert.equal(ig.parentId, null)

  const fb = parseFacebookCommentItem(
    {
      id: '18039099563790750_999',
      message: 'Quero',
      created_time: '2026-12-22T04:40:34+0000',
      from: { id: '999', name: 'Maria' },
      parent_id: '18039099563790750_1',
    },
    '18039099563790750',
  )
  assert.ok(fb)
  assert.equal(fb.text, 'Quero')
  assert.equal(fb.fromId, '999')
  assert.equal(fb.fromUsername, 'Maria')
  assert.equal(fb.parentId, '18039099563790750_1')
  assert.equal(parseFacebookCommentItem({ id: '' }, 'x'), null)
  assert.equal(parseInstagramCommentItem(null, 'x'), null)
})

test('metaComments: busca paginada de comentários respeita host e limite de páginas', async () => {
  const { fetchMediaComments } = await import('../src/providers/metaComments.ts')

  const requested: string[] = []
  const fetchImpl = async (input: string): Promise<Response> => {
    requested.push(input)
    const url = new URL(input)
    assert.equal(url.searchParams.get('access_token'), 'token-secreto')
    if (url.searchParams.get('after') === 'page2') {
      return jsonResponse({
        data: [
          {
            id: 'c2',
            text: 'Segundo',
            timestamp: '2026-12-22T04:41:00+0000',
            from: { id: 'u2', username: 'u2' },
          },
        ],
      })
    }
    assert.equal(url.searchParams.get('fields'), 'id,text,timestamp,from,username,parent_id')
    assert.equal(url.searchParams.get('limit'), '50')
    // URL externa em paging.next não pode ser seguida (token não vaza).
    if (requested.length === 2) {
      return jsonResponse({
        data: [
          {
            id: 'c3',
            text: 'Terceiro',
            timestamp: '2026-12-22T04:42:00+0000',
            from: { id: 'u3', username: 'u3' },
          },
        ],
      })
    }
    return jsonResponse({
      data: [
        {
          id: 'c1',
          text: 'Primeiro',
          timestamp: '2026-12-22T04:40:34+0000',
          from: { id: 'u1', username: 'u1' },
        },
      ],
      paging: {
        next: 'https://graph.facebook.com/v21.0/123/comments?after=page2&access_token=token-secreto',
      },
    })
  }

  const comments = await fetchMediaComments({
    platform: 'INSTAGRAM',
    mediaId: '123',
    accessToken: 'token-secreto',
    maxPages: 2,
    baseUrl: 'https://graph.facebook.com',
    fetchImpl,
  })
  assert.equal(requested.length, 2)
  assert.deepEqual(
    comments.map((comment) => comment.id),
    ['c1', 'c2'],
  )

  // Página externa (host diferente) é ignorada.
  const external = await fetchMediaComments({
    platform: 'INSTAGRAM',
    mediaId: '123',
    accessToken: 't',
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: async () =>
      jsonResponse({
        data: [],
        paging: { next: 'https://evil.example/steal?access_token=t' },
      }),
  })
  assert.deepEqual(external, [])
})

test('metaComments: erro da Graph API vira MetaCommentsError sem vazar token', async () => {
  const { fetchMediaComments, MetaCommentsError } = await import('../src/providers/metaComments.ts')

  await assert.rejects(
    () =>
      fetchMediaComments({
        platform: 'INSTAGRAM',
        mediaId: '123',
        accessToken: 'token-secreto',
        baseUrl: 'https://graph.facebook.com',
        fetchImpl: async () =>
          jsonResponse({ error: { message: 'Invalid OAuth access token', code: 190 } }, 400),
      }),
    (error: unknown) => {
      assert.ok(error instanceof MetaCommentsError)
      assert.equal(error.status, 400)
      assert.equal(error.metaCode, 190)
      assert.equal(error.message.includes('token-secreto'), false)
      return true
    },
  )
})

test('metaComments: lista posts recentes da conta', async () => {
  const { fetchRecentMediaIds } = await import('../src/providers/metaComments.ts')
  let calledUrl = ''
  const ids = await fetchRecentMediaIds({
    platform: 'INSTAGRAM',
    externalId: '17841445695255156',
    accessToken: 'token',
    limit: 10,
    baseUrl: 'https://graph.facebook.com',
    fetchImpl: async (input: string) => {
      calledUrl = input
      return jsonResponse({ data: [{ id: '17977916757075699' }, { id: '18039099563790750' }, {}] })
    },
  })
  assert.match(calledUrl, /\/17841445695255156\/media\?/)
  assert.deepEqual(ids, ['17977916757075699', '18039099563790750'])
})

test('commentPoller: escolha de regra respeita post, gatilho, data e prioridade', async () => {
  const { pickMatchingRuleForComment } = await import('../src/modules/queue/commentPoller.ts')
  const createdEarly = new Date('2026-12-21T00:00:00.000Z')
  const createdLate = new Date('2026-12-22T05:00:00.000Z')
  const rules = [
    {
      id: 'general-any',
      socialAccountId: 'acc',
      postExternalId: null,
      triggerType: 'COMMENT_ANY' as const,
      keywords: [],
      isActive: true,
      createdAt: createdEarly,
    },
    {
      id: 'specific-keyword',
      socialAccountId: 'acc',
      postExternalId: 'post-1',
      triggerType: 'COMMENT_KEYWORD' as const,
      keywords: ['quero', 'link'],
      isActive: true,
      createdAt: createdEarly,
    },
    {
      id: 'inactive',
      socialAccountId: 'acc',
      postExternalId: 'post-1',
      triggerType: 'COMMENT_ANY' as const,
      keywords: [],
      isActive: false,
      createdAt: createdEarly,
    },
  ]
  const commentAt = new Date('2026-12-22T04:40:34.000Z')
  assert.equal(pickMatchingRuleForComment(rules, 'post-1', 'QUERO isso', commentAt)?.id, 'specific-keyword')
  assert.equal(pickMatchingRuleForComment(rules, 'post-1', 'outro texto', commentAt)?.id, 'general-any')
  assert.equal(pickMatchingRuleForComment(rules, 'post-2', 'quero', commentAt)?.id, 'general-any')

  // Regra criada depois do comentário não responde comentário antigo.
  assert.equal(
    pickMatchingRuleForComment(
      rules.map((rule) => ({ ...rule, createdAt: createdLate })),
      'post-1',
      'quero',
      commentAt,
    ),
    null,
  )
})

test('commentPoller: seleção ignora antigos, sem autor, própria conta e sem regra', async () => {
  const { selectCommentsForEnqueue } = await import('../src/modules/queue/commentPoller.ts')
  const watermarkAt = new Date('2026-12-22T05:00:00.000Z')
  const rule = {
    id: 'rule-1',
    socialAccountId: 'acc',
    postExternalId: 'post-1',
    triggerType: 'COMMENT_ANY' as const,
    keywords: [],
    isActive: true,
    createdAt: new Date('2026-12-21T00:00:00.000Z'),
  }
  const make = (id: string, timestamp: string, fromId: string, text = 'oi') => ({
    id,
    text,
    timestamp: new Date(timestamp),
    timestampRaw: timestamp,
    fromId,
    fromUsername: 'user',
    parentId: null,
    mediaId: 'post-1',
  })
  const selection = selectCommentsForEnqueue({
    platform: 'INSTAGRAM',
    accountExternalId: 'ig-business',
    businessIds: new Set(['ig-business']),
    watermarkAt,
    rules: [rule],
    comments: [
      make('old', '2026-12-22T04:40:34.000Z', 'u1'), // antes do watermark
      make('new', '2026-12-22T05:00:01.000Z', 'u1', 'Chama'),
      make('new', '2026-12-22T05:00:01.000Z', 'u1', 'Chama'), // duplicado no lote
      make('no-author', '2026-12-22T05:00:02.000Z', ''),
      make('self', '2026-12-22T05:00:03.000Z', 'ig-business'),
      {
        ...make('no-rule', '2026-12-22T05:00:04.000Z', 'u2'),
        mediaId: 'post-2',
      },
      {
        ...make('no-ts', '2026-12-22T05:00:05.000Z', 'u3'),
        timestamp: null,
        timestampRaw: null,
      },
    ],
  })
  assert.equal(selection.candidates.length, 1)
  assert.equal(selection.candidates[0]?.externalEventId, 'INSTAGRAM:new')
  assert.equal(selection.candidates[0]?.ruleId, 'rule-1')
  assert.equal(selection.skippedOld, 2) // antigo + sem timestamp
  assert.equal(selection.skippedNoAuthor, 1)
  assert.equal(selection.skippedSelf, 1)
  assert.equal(selection.skippedNoRule, 1)

  const payload = selection.candidates[0]?.payload ?? {}
  assert.equal(payload['id'], 'new')
  assert.equal(payload['text'], 'Chama')
  assert.deepEqual(payload['media'], { id: 'post-1' })
  assert.deepEqual(payload['from'], { id: 'u1', username: 'user' })
})

test('commentPoller: documento enfileirado tem o mesmo formato do webhook', async () => {
  const { buildPollQueueDoc } = await import('../src/modules/queue/commentPoller.ts')
  const now = new Date('2026-12-22T05:10:00.000Z')
  const doc = buildPollQueueDoc({
    platform: 'INSTAGRAM',
    accountExternalId: '17841445695255156',
    userId: 'user-1',
    socialAccountId: 'acc-1',
    postExternalId: '17977916757075699',
    externalEventId: 'INSTAGRAM:18183729973385243',
    payload: { id: '18183729973385243', text: 'Chama' },
    now,
  })
  assert.equal(doc['platform'], 'INSTAGRAM')
  assert.equal(doc['accountExternalId'], '17841445695255156')
  assert.equal(doc['userId'], 'user-1')
  assert.equal(doc['socialAccountId'], 'acc-1')
  assert.equal(doc['postExternalId'], '17977916757075699')
  assert.equal(doc['externalEventId'], 'INSTAGRAM:18183729973385243')
  assert.equal(doc['status'], 'PENDING')
  assert.equal(doc['attempts'], 0)
  assert.equal(doc['maxAttempts'], 3)
  assert.equal(doc['nextRunAt'], now)
  assert.equal(doc['claimToken'], null)
  assert.equal(doc['lockedAt'], null)
  assert.equal(doc['lastError'], null)
})

test('fairScheduling: intercala usuários e posts mantendo FIFO dentro de cada post', async () => {
  const { orderFairBatch, payloadPostId } = await import('../src/modules/queue/fairScheduling.ts')
  type Item = { id: string; userId: string; postId: string; createdAt: number }
  const item = (id: string, userId: string, postId: string, createdAt: number): Item => ({
    id,
    userId,
    postId,
    createdAt,
  })
  // Usuário A tem 3 itens no post p1 e 2 no post p2; usuário B tem 1 no q1.
  const items = [
    item('a1', 'A', 'p1', 1),
    item('a2', 'A', 'p1', 2),
    item('a3', 'A', 'p1', 3),
    item('a4', 'A', 'p2', 4),
    item('a5', 'A', 'p2', 5),
    item('b1', 'B', 'q1', 6),
  ]
  const ordered = orderFairBatch(items, 6).map((entry) => entry.id)
  assert.deepEqual(ordered, ['a1', 'b1', 'a4', 'a2', 'a5', 'a3'])
  // Corte por lote: os primeiros itens de cada usuário vêm antes de repetir.
  assert.deepEqual(
    orderFairBatch(items, 3).map((entry) => entry.id),
    ['a1', 'b1', 'a4'],
  )
  assert.deepEqual(orderFairBatch(items, 0), [])

  // Extração do post ID dos payloads de webhook/polling.
  assert.equal(payloadPostId({ media: { id: 'ig-post' } }), 'ig-post')
  assert.equal(payloadPostId({ post_id: 'fb-post' }), 'fb-post')
  assert.equal(payloadPostId({}), null)
  assert.equal(payloadPostId(null), null)
})
