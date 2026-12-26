import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'
import type { UserStatus, UserType } from '../../types/auth.ts'

export interface IUser {
  id: string
  name: string
  email: string
  passwordHash: string
  type: UserType
  status: UserStatus
  /** false até o usuário clicar no link de confirmação enviado por e-mail. */
  emailVerified: boolean
  emailVerificationTokenHash: string | null
  emailVerificationExpires: Date | null
  plan: string
  /** true quando o plano foi concedido à mão pelo admin (Gift/cortesia). */
  manualAccess: boolean
  /** Fim da validade do Gift (null = cortesia sem expiração). */
  accessExpiresAt: Date | null
  /** Preenchido quando o acesso venceu (Gift ou assinatura) e precisa renovar. */
  accessExpiredAt: Date | null
  /** Vencimento (Gift/assinatura) já avisado por e-mail — idempotência do cron. */
  planExpiryNotifiedFor: Date | null
  planSource: 'default' | 'admin' | 'webhook'
  planUpdatedAt: Date | null
  resetTokenHash: string | null
  resetTokenExpires: Date | null
  /** Resumo semanal por e-mail (opt-in). */
  weeklyEmailEnabled: boolean
  /** Semana (YYYY-MM-DD da segunda) do último resumo entregue, para idempotência do cron. */
  lastWeeklySummaryWeek: string | null
  createdAt: Date
  updatedAt: Date
}

const tb_users = mongoose.model<IUser>(
  'tb_users',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      name: { type: String, required: true, trim: true },
      email: { type: String, required: true, unique: true, lowercase: true, trim: true },
      passwordHash: { type: String, required: true },
      type: { type: String, enum: ['user', 'admin'], default: 'user', index: true },
      status: { type: String, enum: ['active', 'inactive', 'blocked'], default: 'inactive', index: true },
      emailVerified: { type: Boolean, default: false, index: true },
      emailVerificationTokenHash: { type: String, default: null },
      emailVerificationExpires: { type: Date, default: null },
      plan: { type: String, default: 'free', lowercase: true, trim: true, index: true },
      manualAccess: { type: Boolean, default: false },
      accessExpiresAt: { type: Date, default: null, index: true },
      accessExpiredAt: { type: Date, default: null },
      planExpiryNotifiedFor: { type: Date, default: null },
      planSource: {
        type: String,
        enum: ['default', 'admin', 'webhook'],
        default: 'default',
      },
      planUpdatedAt: { type: Date, default: null },
      resetTokenHash: { type: String, default: null },
      resetTokenExpires: { type: Date, default: null },
      weeklyEmailEnabled: { type: Boolean, default: false },
      lastWeeklySummaryWeek: { type: String, default: null },
    },
    { timestamps: true },
  ),
)

export default tb_users
