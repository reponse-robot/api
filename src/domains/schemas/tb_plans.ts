import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'
import { PLAN_RESOURCE_KEYS, type PlanResources } from '../../constants/planAccess.ts'

export interface IPlan {
  id: string
  code: string
  name: string
  tagline: string
  priceMonthly: number
  features: string[]
  resources: PlanResources
  /** Cota mensal de DMs/ações processadas incluída no plano. */
  monthlyQuota: number
  /** Limite de contas sociais conectadas no plano. */
  maxSocialAccounts: number
  /** Versão da matriz de acesso já aplicada a este plano. */
  matrixVersion: number
  highlight: boolean
  position: number
  active: boolean
  createdAt: Date
  updatedAt: Date
}

const resourceSchema: Record<string, { type: BooleanConstructor; default: boolean }> = {}
for (const resource of PLAN_RESOURCE_KEYS) {
  resourceSchema[resource] = {
    type: Boolean,
    default: !['analytics', 'tiktokBeta', 'exportData'].includes(resource),
  }
}

const tb_plans = mongoose.model<IPlan>(
  'tb_plans',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      code: { type: String, required: true, unique: true, lowercase: true, trim: true },
      name: { type: String, required: true, trim: true },
      tagline: { type: String, default: '' },
      priceMonthly: { type: Number, default: 0 },
      features: { type: [String], default: [] },
      resources: resourceSchema,
      monthlyQuota: { type: Number, default: 250, min: 0 },
      maxSocialAccounts: { type: Number, default: 1, min: 1 },
      matrixVersion: { type: Number, default: 0 },
      highlight: { type: Boolean, default: false },
      position: { type: Number, default: 0 },
      active: { type: Boolean, default: true },
    },
    { timestamps: true },
  ),
)

export default tb_plans
