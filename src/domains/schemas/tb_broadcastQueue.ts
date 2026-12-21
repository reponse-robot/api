import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export type BroadcastJobStatus = 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED'

export interface IBroadcastQueueJob {
  id: string
  campaignId: string
  userId: string
  socialAccountId: string
  /** Ordem do lote na campanha (1, 2, 3…). */
  batchIndex: number
  /** Geração da campanha quando o lote foi enfileirado (invalida jobs antigos após pausa/retomada). */
  generation: number
  /** IDs de tb_broadcastRecipients deste lote, em ordem FIFO. */
  recipientIds: string[]
  status: BroadcastJobStatus
  attempts: number
  maxAttempts: number
  nextRunAt: Date
  claimToken: string | null
  lockedAt: Date | null
  lastError: string | null
  createdAt: Date
  updatedAt: Date
}

const tb_broadcastQueue = mongoose.model<IBroadcastQueueJob>(
  'tb_broadcastQueue',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      campaignId: { type: String, required: true, index: true },
      userId: { type: String, required: true, index: true },
      socialAccountId: { type: String, required: true },
      batchIndex: { type: Number, required: true, min: 1 },
      generation: { type: Number, default: 0, min: 0 },
      recipientIds: { type: [String], default: [] },
      status: {
        type: String,
        enum: ['PENDING', 'PROCESSING', 'DONE', 'FAILED'],
        default: 'PENDING',
        index: true,
      },
      attempts: { type: Number, default: 0, min: 0 },
      maxAttempts: { type: Number, default: 3, min: 1 },
      nextRunAt: { type: Date, required: true, index: true },
      claimToken: { type: String, default: null },
      lockedAt: { type: Date, default: null },
      lastError: { type: String, default: null },
    },
    { timestamps: true },
  ),
)

tb_broadcastQueue.schema.index({ status: 1, nextRunAt: 1, batchIndex: 1, createdAt: 1 })
tb_broadcastQueue.schema.index({ campaignId: 1, status: 1 })

export default tb_broadcastQueue
