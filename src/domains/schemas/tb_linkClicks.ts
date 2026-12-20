import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export interface ILinkClick {
  id: string
  linkId: string
  userId: string
  slug: string
  /** SHA-256 do IP + sal; o IP puro nunca é armazenado. */
  ipHash: string | null
  userAgent: string | null
  referer: string | null
  clickedAt: Date
  createdAt: Date
  updatedAt: Date
}

const tb_linkClicks = mongoose.model<ILinkClick>(
  'tb_linkClicks',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      linkId: { type: String, required: true, index: true },
      userId: { type: String, required: true, index: true },
      slug: { type: String, required: true },
      ipHash: { type: String, default: null },
      userAgent: { type: String, default: null },
      referer: { type: String, default: null },
      clickedAt: { type: Date, default: Date.now },
    },
    { timestamps: true },
  ),
)

tb_linkClicks.schema.index({ linkId: 1, clickedAt: -1 })
tb_linkClicks.schema.index({ userId: 1, clickedAt: -1 })

export default tb_linkClicks
