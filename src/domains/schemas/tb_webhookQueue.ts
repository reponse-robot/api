import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import type { SocialPlatform } from './tb_socialAccounts.ts'

export type QueueStatus = 'PENDING' | 'PROCESSING' | 'FAILED' | 'DONE'

export interface IWebhookQueue {
  _id: mongoose.Types.ObjectId
  platform: SocialPlatform
  accountExternalId: string
  externalEventId: string
  payload: Record<string, unknown>
  status: QueueStatus
  attempts: number
  maxAttempts: number
  nextRunAt: Date
  claimToken: string | null
  lockedAt: Date | null
  lastError: string | null
  createdAt: Date
  updatedAt: Date
}

const tb_webhookQueue = mongoose.model<IWebhookQueue>(
  'tb_webhookQueue',
  new Schema(
    {
      platform: { type: String, enum: ['INSTAGRAM', 'FACEBOOK', 'TIKTOK'], required: true },
      accountExternalId: { type: String, required: true, index: true },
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
    },
    { timestamps: true },
  ),
)

tb_webhookQueue.schema.index({ status: 1, nextRunAt: 1, createdAt: 1 })
tb_webhookQueue.schema.index({ claimToken: 1 })
// TTL: apaga itens com falha definitiva automaticamente após 7 dias.
tb_webhookQueue.schema.index(
  { updatedAt: 1 },
  { expireAfterSeconds: 604_800, partialFilterExpression: { status: 'FAILED' } },
)
// Itens concluídos ficam retidos por 30 dias: o índice único global de
// `externalEventId` continua bloqueando reentregas da Meta nesse período sem
// acumular a fila para sempre.
tb_webhookQueue.schema.index(
  { updatedAt: 1 },
  { expireAfterSeconds: 2_592_000, partialFilterExpression: { status: 'DONE' } },
)

export default tb_webhookQueue
