import { MetaOAuthError, subscribeInstagramWebhooks } from '../../providers/metaOAuth.ts'

// ============================================================================
// Inscrição best-effort de conta INSTAGRAM nos webhooks da Meta
// (`/{ig-user-id}/subscribed_apps`). Nunca lança: falha vira metadata
// `webhookSubscriptionError` (mensagem sanitizada) e sucesso grava
// `webhookSubscribedAt` (ISO), preservando todos os demais campos de metadata.
// ============================================================================

export interface InstagramWebhookSubscriptionOutcome {
  ok: boolean
  /** Metadata completa a persistir (merge com a metadata existente). */
  metadata: Record<string, unknown>
  /** Detalhe amigável e sanitizado (sem token). */
  detail: string
}

export async function subscribeInstagramWebhooksBestEffort(input: {
  externalId: string
  accessToken: string
  metadata?: Record<string, unknown> | null
}): Promise<InstagramWebhookSubscriptionOutcome> {
  const base: Record<string, unknown> = { ...(input.metadata ?? {}) }
  try {
    const result = await subscribeInstagramWebhooks({
      accountId: input.externalId,
      accessToken: input.accessToken,
    })
    const metadata: Record<string, unknown> = {
      ...base,
      webhookSubscribedAt: new Date().toISOString(),
    }
    delete metadata['webhookSubscriptionError']
    return {
      ok: true,
      metadata,
      detail: `Campos inscritos: ${result.subscribedFields}.`,
    }
  } catch (error) {
    const detail =
      error instanceof MetaOAuthError
        ? error.message
        : 'Não foi possível inscrever a conta nos webhooks da Meta. Tente novamente em instantes.'
    const metadata: Record<string, unknown> = {
      ...base,
      webhookSubscriptionError: detail,
    }
    return { ok: false, metadata, detail }
  }
}
