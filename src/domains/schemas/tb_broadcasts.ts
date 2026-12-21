import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export type BroadcastStatus = 'DRAFT' | 'SENDING' | 'PAUSED' | 'COMPLETED' | 'CANCELED'

export interface IBroadcastCampaign {
  id: string
  userId: string
  socialAccountId: string
  name: string
  messageText: string
  status: BroadcastStatus
  /** Tamanho do lote (padrão 100 contatos por lote). */
  batchSize: number
  /** Intervalo entre lotes em minutos (padrão 15). */
  intervalMinutes: number
  /** Incrementada a cada início/pausa/cancelamento para invalidar jobs antigos. */
  generation: number
  totalRecipients: number
  pendingCount: number
  sentCount: number
  failedCount: number
  skippedCount: number
  nextBatchAt: Date | null
  startedAt: Date | null
  lastBatchAt: Date | null
  completedAt: Date | null
  lastError: string | null
  createdAt: Date
  updatedAt: Date
}

const tb_broadcasts = mongoose.model<IBroadcastCampaign>(
  'tb_broadcasts',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      userId: { type: String, required: true, index: true },
      socialAccountId: { type: String, required: true, index: true },
      name: { type: String, required: true, trim: true },
      messageText: { type: String, required: true },
      status: {
        type: String,
        enum: ['DRAFT', 'SENDING', 'PAUSED', 'COMPLETED', 'CANCELED'],
        default: 'DRAFT',
        index: true,
      },
      batchSize: { type: Number, default: 100, min: 1 },
      intervalMinutes: { type: Number, default: 15, min: 1 },
      generation: { type: Number, default: 0, min: 0 },
      totalRecipients: { type: Number, default: 0, min: 0 },
      pendingCount: { type: Number, default: 0, min: 0 },
      sentCount: { type: Number, default: 0, min: 0 },
      failedCount: { type: Number, default: 0, min: 0 },
      skippedCount: { type: Number, default: 0, min: 0 },
      nextBatchAt: { type: Date, default: null },
      startedAt: { type: Date, default: null },
      lastBatchAt: { type: Date, default: null },
      completedAt: { type: Date, default: null },
      lastError: { type: String, default: null },
    },
    { timestamps: true },
  ),
)

tb_broadcasts.schema.index({ userId: 1, createdAt: -1 })
tb_broadcasts.schema.index({ socialAccountId: 1, status: 1 })
tb_broadcasts.schema.index({ status: 1, nextBatchAt: 1 })

export default tb_broadcasts
