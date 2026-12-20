import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export type TriggerType = 'COMMENT_KEYWORD' | 'COMMENT_ANY' | 'NEW_FOLLOWER'
export type ActionChannel = 'PUBLIC_REPLY' | 'DIRECT_MESSAGE' | 'BOTH'

export interface IAutomationRule {
  id: string
  userId: string
  socialAccountId: string
  name: string
  /** null = vale para todos os posts. */
  postExternalId: string | null
  triggerType: TriggerType
  keywords: string[]
  actionChannel: ActionChannel
  publicTemplates: string[]
  dmTemplates: string[]
  shortLinkId: string | null
  cooldownMinutes: number
  isActive: boolean
  createdAt: Date
  updatedAt: Date
}

const tb_automationRules = mongoose.model<IAutomationRule>(
  'tb_automationRules',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      userId: { type: String, required: true, index: true },
      socialAccountId: { type: String, required: true, index: true },
      name: { type: String, required: true, trim: true },
      postExternalId: { type: String, default: null, trim: true },
      triggerType: {
        type: String,
        enum: ['COMMENT_KEYWORD', 'COMMENT_ANY', 'NEW_FOLLOWER'],
        default: 'COMMENT_KEYWORD',
      },
      keywords: { type: [String], default: [] },
      actionChannel: {
        type: String,
        enum: ['PUBLIC_REPLY', 'DIRECT_MESSAGE', 'BOTH'],
        default: 'BOTH',
      },
      publicTemplates: { type: [String], default: [] },
      dmTemplates: { type: [String], default: [] },
      shortLinkId: { type: String, default: null },
      cooldownMinutes: { type: Number, default: 60, min: 0 },
      isActive: { type: Boolean, default: true, index: true },
    },
    { timestamps: true },
  ),
)

tb_automationRules.schema.index({ socialAccountId: 1, isActive: 1, postExternalId: 1 })
tb_automationRules.schema.index({ userId: 1, createdAt: -1 })

export default tb_automationRules
