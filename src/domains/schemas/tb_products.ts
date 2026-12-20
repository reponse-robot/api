import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export type ProductType = 'course' | 'orientation' | 'mentorship' | 'consulting'

export interface IProduct {
  id: string
  slug: string
  type: ProductType
  title: string
  summary: string
  description: string | null
  price: number
  compareAtPrice: number | null
  durationLabel: string | null
  formatLabel: string | null
  includes: string[]
  accessUrl: string | null
  featured: boolean
  active: boolean
  position: number
  createdAt: Date
  updatedAt: Date
}

const tb_products = mongoose.model<IProduct>(
  'tb_products',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
      type: {
        type: String,
        enum: ['course', 'orientation', 'mentorship', 'consulting'],
        required: true,
      },
      title: { type: String, required: true, trim: true },
      summary: { type: String, default: '' },
      description: { type: String, default: null },
      price: { type: Number, required: true, min: 0 },
      compareAtPrice: { type: Number, default: null },
      durationLabel: { type: String, default: null },
      formatLabel: { type: String, default: null },
      includes: { type: [String], default: [] },
      accessUrl: { type: String, default: null },
      featured: { type: Boolean, default: false },
      active: { type: Boolean, default: true },
      position: { type: Number, default: 0 },
    },
    { timestamps: true },
  ),
)

export default tb_products
