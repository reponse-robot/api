import test from 'node:test'
import assert from 'node:assert/strict'

test('disparos em lote: divide contatos em lotes de 100 e agenda um lote a cada 15 minutos', async () => {
  const { planBroadcastBatches, splitIntoBroadcastBatches } = await import(
    '../src/modules/broadcasts/broadcastPlan.ts'
  )

  const recipients = Array.from({ length: 250 }, (_, index) => `contato-${index + 1}`)
  const chunks = splitIntoBroadcastBatches(recipients, 100)
  assert.equal(chunks.length, 3)
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [100, 100, 50],
  )
  assert.equal(chunks[0]?.[0], 'contato-1')
  assert.equal(chunks[2]?.[49], 'contato-250')

  const start = new Date('2026-12-21T12:00:00.000Z')
  const planned = planBroadcastBatches(recipients, 100, 15, start)
  assert.equal(planned.length, 3)
  assert.deepEqual(
    planned.map((batch) => batch.batchIndex),
    [1, 2, 3],
  )
  assert.equal(planned[0]?.scheduledAt.toISOString(), '2026-12-21T12:00:00.000Z')
  assert.equal(planned[1]?.scheduledAt.toISOString(), '2026-12-21T12:15:00.000Z')
  assert.equal(planned[2]?.scheduledAt.toISOString(), '2026-12-21T12:30:00.000Z')
  assert.equal(planned[0]?.items.length, 100)
  assert.equal(planned[2]?.items.length, 50)

  assert.deepEqual(planBroadcastBatches([], 100, 15, start), [])
  assert.equal(splitIntoBroadcastBatches([1, 2, 3], 0).length, 3)
})

test('disparos em lote: público e mensagem obedecem regras de elegibilidade/limite', async () => {
  const { isValidSpintax } = await import('../src/helpers/spintax.ts')
  assert.equal(isValidSpintax('{Oi|Olá}, tudo bem?'), true)
  assert.equal(isValidSpintax('{Oi|Olá'), false)
})
