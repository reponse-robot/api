import tb_socialAccounts, {
  type AccountHealthStatus,
  type ISocialAccount,
} from '../../domains/schemas/tb_socialAccounts.ts'
import { encryptToken } from '../../helpers/crypto.ts'

export interface PublicSocialAccount {
  id: string
  platform: ISocialAccount['platform']
  externalId: string
  username: string
  isActive: boolean
  healthStatus: AccountHealthStatus
  lastCheckedAt: Date | null
  lastError: string | null
  lastWebhookAt: Date | null
  tokenExpiresAt: Date | null
  hasRefreshToken: boolean
  metadata: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
}

/** Projeção pública usada em todas as respostas (nunca inclui tokens). */
export function toPublicAccount(account: ISocialAccount): PublicSocialAccount {
  return {
    id: account.id,
    platform: account.platform,
    externalId: account.externalId,
    username: account.username,
    isActive: account.isActive,
    healthStatus: account.healthStatus,
    lastCheckedAt: account.lastCheckedAt,
    lastError: account.lastError,
    lastWebhookAt: account.lastWebhookAt,
    tokenExpiresAt: account.tokenExpiresAt,
    hasRefreshToken: Boolean(account.refreshTokenEnc),
    metadata: account.metadata ?? {},
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  }
}

export interface AccountQuotaInput {
  userId: string
  isAdmin: boolean
  maxAccounts: number
  /** Quantas contas novas (que ainda não existem para o usuário) serão adicionadas. */
  adding: number
}

export type AccountQuotaResult =
  | { ok: true; current: number; limit: number | null; available: number | null }
  | { ok: false; current: number; limit: number; available: number }

/**
 * Regra única de limite de contas do plano (usada pela criação manual e pelo
 * OAuth). Admin não tem limite; reconexões de contas existentes não consomem
 * vaga porque o chamador informa apenas `adding` = contas novas.
 *
 * Deve ser chamada dentro do lock por usuário (`acquireUserLock`) junto com a
 * gravação para evitar check-then-act em fluxos concorrentes.
 */
export async function checkAccountQuota(input: AccountQuotaInput): Promise<AccountQuotaResult> {
  const current = await tb_socialAccounts.countDocuments({ userId: input.userId })
  if (input.isAdmin) {
    return { ok: true, current, limit: null, available: null }
  }
  const limit = Math.max(0, input.maxAccounts)
  const available = Math.max(0, limit - current)
  if (input.adding > available) {
    return { ok: false, current, limit, available }
  }
  return { ok: true, current, limit, available }
}

export interface OAuthSelectionCandidate {
  key: string
  platform: ISocialAccount['platform']
  externalId: string
}

export interface OAuthSelectionPlan {
  /** Chave do primeiro candidato que já pertence a outro usuário (null = sem conflito). */
  conflictKey: string | null
  reconnectKeys: string[]
  newKeys: string[]
}

/**
 * Planeja a seleção OAuth antes de qualquer gravação: identifica conflito com
 * conta de outro usuário e separa reconexões (mesmo usuário) de contas novas.
 * Função pura, testável sem banco.
 */
export function planOAuthSelection(input: {
  selected: OAuthSelectionCandidate[]
  existing: Array<Pick<ISocialAccount, 'userId' | 'platform' | 'externalId'>>
  userId: string
}): OAuthSelectionPlan {
  const byKey = new Map<string, Pick<ISocialAccount, 'userId' | 'platform' | 'externalId'>>()
  for (const account of input.existing) {
    byKey.set(`${account.platform}:${account.externalId}`, account)
  }

  let conflictKey: string | null = null
  const reconnectKeys: string[] = []
  const newKeys: string[] = []

  for (const candidate of input.selected) {
    const existing = byKey.get(`${candidate.platform}:${candidate.externalId}`)
    if (existing && existing.userId !== input.userId) {
      if (conflictKey === null) conflictKey = candidate.key
      continue
    }
    if (existing) reconnectKeys.push(candidate.key)
    else newKeys.push(candidate.key)
  }

  return { conflictKey, reconnectKeys, newKeys }
}

export interface RestorableAccountSnapshot {
  id: string
  userId: string
  /** Documento completo da conta antes da atualização, sem `_id`/`__v`. */
  document: Record<string, unknown>
}

/** Snapshot completo (sem `_id`/`__v`) para restaurar conta atualizada em rollback. */
export function toRestorableSnapshot(account: ISocialAccount): RestorableAccountSnapshot {
  const document = { ...(account as unknown as Record<string, unknown>) }
  delete document['_id']
  delete document['__v']
  return { id: account.id, userId: account.userId, document }
}

export interface SaveOAuthAccountInput {
  userId: string
  platform: ISocialAccount['platform']
  externalId: string
  username: string
  accessToken: string
  tokenExpiresAt: Date | null
  metadata: Record<string, unknown>
}

/** Cria uma conta social a partir do OAuth com `id` pré-gerado (rollback por id). */
export async function createOAuthAccount(input: SaveOAuthAccountInput, id: string): Promise<PublicSocialAccount> {
  const created = await tb_socialAccounts.create({
    id,
    userId: input.userId,
    platform: input.platform,
    externalId: input.externalId,
    username: input.username,
    accessTokenEnc: encryptToken(input.accessToken),
    refreshTokenEnc: null,
    tokenExpiresAt: input.tokenExpiresAt,
    metadata: input.metadata,
    isActive: true,
    healthStatus: 'connected',
    lastError: null,
  })
  return toPublicAccount(created.toObject() as unknown as ISocialAccount)
}

/** Reconecta a conta existente do próprio usuário (token, username, metadados e saúde). */
export async function updateOAuthAccount(
  input: SaveOAuthAccountInput,
  existingId: string,
): Promise<PublicSocialAccount> {
  const now = new Date()
  const updated = await tb_socialAccounts
    .findOneAndUpdate(
      { id: existingId, userId: input.userId },
      {
        $set: {
          accessTokenEnc: encryptToken(input.accessToken),
          username: input.username,
          tokenExpiresAt: input.tokenExpiresAt,
          metadata: input.metadata,
          healthStatus: 'connected',
          lastError: null,
          lastCheckedAt: now,
        },
      },
      { new: true },
    )
    .lean()
  if (!updated) throw new Error('Conta social não encontrada para reconexão.')
  return toPublicAccount(updated as unknown as ISocialAccount)
}

export interface RollbackOAuthWritesInput {
  userId: string
  /** IDs criados nesta requisição (serão deletados). */
  createdIds: string[]
  /** Snapshots das contas atualizadas nesta requisição (serão restaurados). */
  snapshots: RestorableAccountSnapshot[]
}

function logRollbackError(operation: string, error: unknown): void {
  const name = error instanceof Error ? error.name : 'UnknownError'
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : ''
  console.error(`[oauth] rollback falhou (${operation}):`, { name, code })
}

/**
 * Desfaz gravações parciais do `complete` OAuth: apaga as contas criadas
 * nesta requisição e restaura os snapshots das contas atualizadas (ordem
 * inversa). Nunca lança: cada passo é protegido e logado sem dados sensíveis.
 */
export async function rollbackOAuthWrites(input: RollbackOAuthWritesInput): Promise<void> {
  if (input.createdIds.length > 0) {
    try {
      await tb_socialAccounts.deleteMany({ userId: input.userId, id: { $in: input.createdIds } })
    } catch (error) {
      logRollbackError('delete', error)
    }
  }
  for (const snapshot of [...input.snapshots].reverse()) {
    try {
      await tb_socialAccounts.replaceOne({ id: snapshot.id, userId: snapshot.userId }, snapshot.document, {
        timestamps: false,
      })
    } catch (error) {
      logRollbackError('replace', error)
    }
  }
}
