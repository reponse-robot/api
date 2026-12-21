import tb_interactionLogs from '../../domains/schemas/tb_interactionLogs.ts'
import type { ISocialAccount } from '../../domains/schemas/tb_socialAccounts.ts'

export interface EligibleBroadcastContact {
  externalUserId: string
  lastInteractionAt: Date | null
}

/**
 * Público elegível do disparo em lote: contatos que JÁ INTERAGIRAM com a conta
 * (comentaram e tiveram resposta/DM enviada com sucesso — `status: 'SENT'` em
 * tb_interactionLogs), deduplicados por externalUserId e excluindo a própria
 * conta. A API oficial da Meta não expõe a lista completa de seguidores nem
 * permite DM fria para quem nunca interagiu; por isso o público é limitado a
 * esses contatos.
 */
export async function findEligibleBroadcastContacts(
  userId: string,
  account: Pick<ISocialAccount, 'id' | 'externalId' | 'metadata'>,
): Promise<EligibleBroadcastContact[]> {
  const rows = await tb_interactionLogs.aggregate<{ _id: string; lastAt: Date | null }>([
    {
      $match: {
        userId,
        socialAccountId: account.id,
        status: 'SENT',
        externalUserId: { $nin: [null, ''] },
      },
    },
    {
      $group: {
        _id: '$externalUserId',
        lastAt: { $max: '$createdAt' },
      },
    },
    // Ordem FIFO determinística: quem interagiu primeiro entra primeiro.
    { $sort: { lastAt: 1, _id: 1 } },
  ])

  const businessIds = new Set(
    [account.externalId, String(account.metadata?.['instagramBusinessId'] ?? '')].filter(Boolean),
  )
  return rows
    .filter((row) => typeof row._id === 'string' && row._id.length > 0 && !businessIds.has(row._id))
    .map((row) => ({ externalUserId: row._id, lastInteractionAt: row.lastAt ?? null }))
}
