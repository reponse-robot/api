import { env } from '../../../config/env.ts'
import CaktoEventRepository from './caktoEventRepository.ts'

// Retenção dos LOGS do webhook Cakto (default 30 dias; 0 desliga o expurgo).
export const DEFAULT_CAKTO_EVENTS_RETENTION_DAYS = 30

export function caktoEventsRetentionDays(): number {
  return env.CAKTO_EVENTS_RETENTION_DAYS
}

/** Remove logs recebidos antes de `now - retentionDays`. */
export async function purgeExpiredCaktoEvents(now = new Date()): Promise<number> {
  const days = caktoEventsRetentionDays()
  if (days <= 0) return 0
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000)
  return CaktoEventRepository.purgeOlderThan(cutoff)
}
