import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import type { SocialPlatform } from './tb_socialAccounts.ts'

export type QueueStatus = 'PENDING' | 'PROCESSING' | 'FAILED' | 'DONE'

export interface IWebhookQueue {
  _id: mongoose.Types.ObjectId
  platform: SocialPlatform
  accountExternalId: string
  /** Campos de controle/fairness (preenchidos por webhook e polling; legado pode ser null). */
  userId: string | null
  socialAccountId: string | null
  postExternalId: string | null
  externalEventId: string
  payload: Record<string, unknown>
  status: QueueStatus
  attempts: number
  maxAttempts: number
  nextRunAt: Date
  claimToken: string | null
  lockedAt: Date | null
  lastError: string | null
  /** Data em que o documento pode ser removido pelo TTL (FAILED/DONE); null = não expira. */
  expiresAt: Date | null
  createdAt: Date
  updatedAt: Date
}

const tb_webhookQueue = mongoose.model<IWebhookQueue>(
  'tb_webhookQueue',
  new Schema(
    {
      platform: { type: String, enum: ['INSTAGRAM', 'FACEBOOK', 'TIKTOK'], required: true },
      accountExternalId: { type: String, required: true, index: true },
      // Controle por usuário e por post para o rodízio justo da fila.
      userId: { type: String, default: null, index: true },
      socialAccountId: { type: String, default: null },
      postExternalId: { type: String, default: null },
      externalEventId: { type: String, required: true, unique: true },
      payload: { type: Schema.Types.Mixed, required: true },
      status: {
        type: String,
        enum: ['PENDING', 'PROCESSING', 'FAILED', 'DONE'],
        default: 'PENDING',
        index: true,
      },
      attempts: { type: Number, default: 0 },
      maxAttempts: { type: Number, default: 3 },
      nextRunAt: { type: Date, default: Date.now },
      claimToken: { type: String, default: null },
      lockedAt: { type: Date, default: null },
      lastError: { type: String, default: null },
      expiresAt: { type: Date, default: null },
    },
    { timestamps: true },
  ),
)

tb_webhookQueue.schema.index({ status: 1, nextRunAt: 1, createdAt: 1 })
tb_webhookQueue.schema.index({ userId: 1, status: 1, createdAt: 1 })
tb_webhookQueue.schema.index({ claimToken: 1 })
// TTL único em `expiresAt` (expiração imediata quando a data chega):
// FAILED grava now+7 dias; DONE grava now+30 dias para manter o índice único
// global de `externalEventId` bloqueando reentregas da Meta; PENDING/PROCESSING
// ficam com expiresAt=null (nunca expiram). Um único índice evita o conflito de
// dois índices TTL sobre o mesmo campo.
tb_webhookQueue.schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export default tb_webhookQueue
