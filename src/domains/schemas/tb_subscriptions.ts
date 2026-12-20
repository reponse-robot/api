import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export type SubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'canceled'
  | 'past_due'
  | 'unpaid'
  | 'incomplete'

export interface ISubscription {
  id: string
  userId: string
  provider: string
  externalSubscriptionId: string | null
  planType: string
  status: SubscriptionStatus
  currentPeriodStart: Date | null
  currentPeriodEnd: Date | null
  cancelAtPeriodEnd: boolean
  lastEventAt: Date | null
  createdAt: Date
  updatedAt: Date
}

// Assinaturas de plano (criador/pro/agencia e planos customizados). O webhook
// do provedor é a fonte que ativa, renova ou revoga. O `planType` é o código
// do plano (tb_plans.code).
const tb_subscriptions = mongoose.model<ISubscription>(
  'tb_subscriptions',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      userId: { type: String, required: true, index: true },
      provider: { type: String, required: true, trim: true, lowercase: true },
      externalSubscriptionId: { type: String, default: null },
      planType: { type: String, required: true, trim: true, lowercase: true },
      status: {
        type: String,
        enum: ['active', 'trialing', 'canceled', 'past_due', 'unpaid', 'incomplete'],
        default: 'active',
        index: true,
      },
      currentPeriodStart: { type: Date, default: null },
      currentPeriodEnd: { type: Date, default: null, index: true },
      cancelAtPeriodEnd: { type: Boolean, default: false },
      lastEventAt: { type: Date, default: null },
    },
    { timestamps: true },
  ),
)

tb_subscriptions.schema.index(
  { provider: 1, externalSubscriptionId: 1 },
  { unique: true, partialFilterExpression: { externalSubscriptionId: { $type: 'string' } } },
)

export default tb_subscriptions
