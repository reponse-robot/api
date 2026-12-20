import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export type SocialPlatform = 'INSTAGRAM' | 'FACEBOOK' | 'TIKTOK'
export const SOCIAL_PLATFORMS: SocialPlatform[] = ['INSTAGRAM', 'FACEBOOK', 'TIKTOK']

export type AccountHealthStatus = 'connected' | 'needs_reconnect' | 'error'

export interface ISocialAccount {
  id: string
  userId: string
  platform: SocialPlatform
  /** ID externo na plataforma (IG Business ID ou Page ID). */
  externalId: string
  username: string
  /** Token criptografado em AES-256-GCM (nunca retornado pela API). */
  accessTokenEnc: string
  refreshTokenEnc: string | null
  tokenExpiresAt: Date | null
  isActive: boolean
  healthStatus: AccountHealthStatus
  lastCheckedAt: Date | null
  lastError: string | null
  lastWebhookAt: Date | null
  metadata: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
}

const tb_socialAccounts = mongoose.model<ISocialAccount>(
  'tb_socialAccounts',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      userId: { type: String, required: true, index: true },
      platform: { type: String, enum: ['INSTAGRAM', 'FACEBOOK', 'TIKTOK'], required: true },
      externalId: { type: String, required: true, trim: true },
      username: { type: String, required: true, trim: true },
      accessTokenEnc: { type: String, required: true },
      refreshTokenEnc: { type: String, default: null },
      tokenExpiresAt: { type: Date, default: null },
      isActive: { type: Boolean, default: true },
      healthStatus: {
        type: String,
        enum: ['connected', 'needs_reconnect', 'error'],
        default: 'connected',
      },
      lastCheckedAt: { type: Date, default: null },
      lastError: { type: String, default: null },
      lastWebhookAt: { type: Date, default: null },
      metadata: { type: Schema.Types.Mixed, default: {} },
    },
    { timestamps: true },
  ),
)

tb_socialAccounts.schema.index({ platform: 1, externalId: 1 }, { unique: true })
tb_socialAccounts.schema.index({ userId: 1, platform: 1 })

export default tb_socialAccounts
