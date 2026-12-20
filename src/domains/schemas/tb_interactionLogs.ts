import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'
import type { SocialPlatform } from './tb_socialAccounts.ts'

export type InteractionStatus = 'SENT' | 'SKIPPED_COOLDOWN' | 'SKIPPED_QUOTA' | 'FAILED'

export interface IInteractionLog {
  id: string
  userId: string
  automationId: string
  socialAccountId: string
  platform: SocialPlatform
  externalEventId: string
  externalUserId: string
  externalPostId: string | null
  externalCommentId: string | null
  commentText: string | null
  replySent: string | null
  dmSent: string | null
  status: InteractionStatus
  error: string | null
  rawContext: Record<string, unknown> | null
  createdAt: Date
  updatedAt: Date
}

const tb_interactionLogs = mongoose.model<IInteractionLog>(
  'tb_interactionLogs',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      userId: { type: String, required: true, index: true },
      automationId: { type: String, required: true },
      socialAccountId: { type: String, required: true },
      platform: { type: String, enum: ['INSTAGRAM', 'FACEBOOK', 'TIKTOK'], required: true },
      externalEventId: { type: String, required: true, unique: true },
      externalUserId: { type: String, required: true },
      externalPostId: { type: String, default: null },
      externalCommentId: { type: String, default: null },
      commentText: { type: String, default: null },
      replySent: { type: String, default: null },
      dmSent: { type: String, default: null },
      status: {
        type: String,
        enum: ['SENT', 'SKIPPED_COOLDOWN', 'SKIPPED_QUOTA', 'FAILED'],
        required: true,
      },
      error: { type: String, default: null },
      rawContext: { type: Schema.Types.Mixed, default: null },
    },
    { timestamps: true },
  ),
)

tb_interactionLogs.schema.index({ automationId: 1, externalUserId: 1, status: 1, createdAt: -1 })
tb_interactionLogs.schema.index({ userId: 1, createdAt: -1 })
tb_interactionLogs.schema.index({ userId: 1, status: 1, createdAt: -1 })

export default tb_interactionLogs
