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

export interface UpsertOAuthAccountInput {
  userId: string
  platform: ISocialAccount['platform']
  externalId: string
  username: string
  accessToken: string
  tokenExpiresAt: Date | null
  metadata: Record<string, unknown>
}

export interface UpsertOAuthAccountResult {
  action: 'created' | 'updated'
  account: PublicSocialAccount
}

/**
 * Cria a conta social a partir do OAuth ou reconecta a conta existente do
 * mesmo usuário (atualiza token criptografado, username, metadados e saúde).
 */
export async function upsertOAuthAccount(
  input: UpsertOAuthAccountInput,
  existing: ISocialAccount | null,
): Promise<UpsertOAuthAccountResult> {
  const accessTokenEnc = encryptToken(input.accessToken)
  const now = new Date()

  if (existing) {
    const updated = await tb_socialAccounts
      .findOneAndUpdate(
        { id: existing.id, userId: input.userId },
        {
          $set: {
            accessTokenEnc,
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
    if (updated) {
      return { action: 'updated', account: toPublicAccount(updated as unknown as ISocialAccount) }
    }
  }

  const created = await tb_socialAccounts.create({
    userId: input.userId,
    platform: input.platform,
    externalId: input.externalId,
    username: input.username,
    accessTokenEnc,
    refreshTokenEnc: null,
    tokenExpiresAt: input.tokenExpiresAt,
    metadata: input.metadata,
    isActive: true,
    healthStatus: 'connected',
    lastError: null,
  })
  return { action: 'created', account: toPublicAccount(created.toObject() as unknown as ISocialAccount) }
}
