import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export interface IShortLink {
  id: string
  userId: string
  slug: string
  title: string
  targetUrl: string
  totalClicks: number
  lastClickAt: Date | null
  createdAt: Date
  updatedAt: Date
}

const tb_shortLinks = mongoose.model<IShortLink>(
  'tb_shortLinks',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      userId: { type: String, required: true, index: true },
      slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
      title: { type: String, default: '', trim: true },
      targetUrl: { type: String, required: true, trim: true },
      totalClicks: { type: Number, default: 0, min: 0 },
      lastClickAt: { type: Date, default: null },
    },
    { timestamps: true },
  ),
)

export default tb_shortLinks
