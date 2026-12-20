import crypto from 'node:crypto'
import tb_userLocks from '../../domains/schemas/tb_userLocks.ts'

/** TTL curto do lock por usuário (segundos); cobre apenas as gravações no banco. */
export const USER_LOCK_TTL_MS = 15_000
const DEFAULT_RETRY_ATTEMPTS = 4
const DEFAULT_RETRY_DELAY_MS = 120

export interface UserLockHandle {
  userId: string
  token: string
  /** Libera o lock somente se ainda pertencer a este token (idempotente). */
  release: () => Promise<void>
}

export interface AcquireUserLockOptions {
  /** Timestamp em ms usado como "agora" (testes). */
  now?: number
  ttlMs?: number
  attempts?: number
  retryDelayMs?: number
  token?: string
}

/** Calcula a expiração do lock (função pura para testes). */
export function lockExpiresAt(now: number, ttlMs: number): Date {
  return new Date(now + Math.max(1, Math.floor(ttlMs)))
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeHandle(userId: string, token: string): UserLockHandle {
  let released = false
  return {
    userId,
    token,
    release: async () => {
      if (released) return
      released = true
      try {
        await tb_userLocks.deleteOne({ _id: userId, token })
      } catch (error) {
        // Nunca mascara o erro original do fluxo; o TTL curto expira o lock.
        const name = error instanceof Error ? error.name : 'UnknownError'
        console.error('[lock] falha ao liberar lock de usuário:', { name })
      }
    },
  }
}

/**
 * Adquire o lock do usuário via insert atômico (`_id = userId`). Se o lock já
 * existe, tenta assumi-lo somente quando `expiresAt <= agora` (o monitor TTL
 * do MongoDB não é instantâneo). Se continuar ocupado após retries curtos,
 * retorna `null` para o chamador responder 409 amigável.
 */
export async function acquireUserLock(
  userId: string,
  options: AcquireUserLockOptions = {},
): Promise<UserLockHandle | null> {
  const ttlMs = options.ttlMs ?? USER_LOCK_TTL_MS
  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULT_RETRY_ATTEMPTS))
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS)
  const token = options.token ?? crypto.randomBytes(16).toString('hex')

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const now = options.now ?? Date.now()
    const expiresAt = lockExpiresAt(now, ttlMs)
    try {
      await tb_userLocks.create({ _id: userId, token, expiresAt })
      return makeHandle(userId, token)
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error
    }

    const stolen = await tb_userLocks
      .findOneAndUpdate(
        { _id: userId, expiresAt: { $lte: new Date(now) } },
        { $set: { token, expiresAt } },
        { new: true },
      )
      .lean()
    if (stolen && stolen.token === token) return makeHandle(userId, token)

    if (attempt < attempts - 1) await sleep(retryDelayMs)
  }

  return null
}
