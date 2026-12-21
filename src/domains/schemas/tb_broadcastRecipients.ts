import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export type BroadcastRecipientStatus = 'PENDING' | 'PROCESSING' | 'SENT' | 'FAILED' | 'SKIPPED'

export interface IBroadcastRecipient {
  id: string
  campaignId: string
  userId: string
  socialAccountId: string
  /** ID externo do contato na Meta (IGSID/PSID) — usado como recipient.id na DM. */
  externalUserId: string
  /** Ordem FIFO do contato dentro da campanha. */
  position: number
  status: BroadcastRecipientStatus
  attempts: number
  lastError: string | null
  sentAt: Date | null
  claimToken: string | null
  lockedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

const tb_broadcastRecipients = mongoose.model<IBroadcastRecipient>(
  'tb_broadcastRecipients',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      campaignId: { type: String, required: true, index: true },
      userId: { type: String, required: true, index: true },
      socialAccountId: { type: String, required: true },
      externalUserId: { type: String, required: true },
      position: { type: Number, required: true },
      status: {
        type: String,
        enum: ['PENDING', 'PROCESSING', 'SENT', 'FAILED', 'SKIPPED'],
        default: 'PENDING',
        index: true,
      },
      attempts: { type: Number, default: 0, min: 0 },
      lastError: { type: String, default: null },
      sentAt: { type: Date, default: null },
      claimToken: { type: String, default: null },
      lockedAt: { type: Date, default: null },
    },
    { timestamps: true },
  ),
)

tb_broadcastRecipients.schema.index({ campaignId: 1, externalUserId: 1 }, { unique: true })
tb_broadcastRecipients.schema.index({ campaignId: 1, status: 1, position: 1 })

export default tb_broadcastRecipients
