import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'
import type { ProductType } from './tb_products.ts'

export type OrderStatus = 'pending' | 'paid' | 'canceled' | 'refunded'
export type PaymentMethod = 'pix' | 'card' | 'manual' | 'contact'

export interface IOrder {
  id: string
  userId: string
  productId: string
  productTitle: string
  productType: ProductType
  amount: number
  status: OrderStatus
  paymentMethod: PaymentMethod
  notes: string | null
  paidAt: Date | null
  createdAt: Date
  updatedAt: Date
}

const tb_orders = mongoose.model<IOrder>(
  'tb_orders',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      userId: { type: String, required: true, index: true },
      productId: { type: String, required: true, index: true },
      productTitle: { type: String, required: true },
      productType: { type: String, required: true },
      amount: { type: Number, required: true, min: 0 },
      status: {
        type: String,
        enum: ['pending', 'paid', 'canceled', 'refunded'],
        default: 'pending',
        index: true,
      },
      paymentMethod: {
        type: String,
        enum: ['pix', 'card', 'manual', 'contact'],
        default: 'pix',
      },
      notes: { type: String, default: null },
      paidAt: { type: Date, default: null },
    },
    { timestamps: true },
  ),
)

export default tb_orders
