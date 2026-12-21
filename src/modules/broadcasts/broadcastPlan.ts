/**
 * Regras puras de fatiamento/agendamento dos disparos em lote.
 * O modelo de teste é: lotes de até 100 contatos, um lote a cada 15 minutos.
 */
export interface PlannedBroadcastBatch<T> {
  batchIndex: number
  items: T[]
  scheduledAt: Date
}

export function splitIntoBroadcastBatches<T>(items: T[], batchSize: number): T[][] {
  const size = Number.isFinite(batchSize) ? Math.max(1, Math.floor(batchSize)) : 100
  const batches: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size))
  }
  return batches
}

/** Agenda o lote 1 em `startAt`, o lote 2 em `startAt + intervalo`, etc. (FIFO). */
export function planBroadcastBatches<T>(
  items: T[],
  batchSize: number,
  intervalMinutes: number,
  startAt: Date,
): PlannedBroadcastBatch<T>[] {
  const safeIntervalMs = Math.max(1, Number.isFinite(intervalMinutes) ? intervalMinutes : 15) * 60_000
  return splitIntoBroadcastBatches(items, batchSize).map((batch, index) => ({
    batchIndex: index + 1,
    items: batch,
    scheduledAt: new Date(startAt.getTime() + index * safeIntervalMs),
  }))
}
