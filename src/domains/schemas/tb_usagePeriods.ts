import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export interface IUsagePeriod {
  id: string
  userId: string
  /** Período mensal no formato YYYY-MM (UTC). */
  periodKey: string
  /** Cota mensal efetiva no momento do uso (snapshot do plano). */
  quota: number
  actionsUsed: number
  periodStart: Date
  periodEnd: Date
  createdAt: Date
  updatedAt: Date
}

/**
 * Consumo mensal de DMs/ações por usuário. O índice único (userId, periodKey)
 * garante um único documento por período, permitindo o incremento atômico com
 * `$expr: { $lt: ['$actionsUsed', '$quota'] }`.
 */
const tb_usagePeriods = mongoose.model<IUsagePeriod>(
  'tb_usagePeriods',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      userId: { type: String, required: true, index: true },
      periodKey: { type: String, required: true },
      quota: { type: Number, required: true, min: 0 },
      actionsUsed: { type: Number, default: 0, min: 0 },
      periodStart: { type: Date, required: true },
      periodEnd: { type: Date, required: true },
    },
    { timestamps: true },
  ),
)

tb_usagePeriods.schema.index({ userId: 1, periodKey: 1 }, { unique: true })

export default tb_usagePeriods
