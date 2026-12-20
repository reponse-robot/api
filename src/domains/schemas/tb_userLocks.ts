import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'

/**
 * Lock atômico por usuário no MongoDB (TTL curto). Serializa operações que
 * criam contas sociais (OAuth `complete` e criação manual) para impedir que
 * dois fluxos concorrentes estourem `maxSocialAccounts` ou dupliquem contas.
 * O `_id` é o `userId`; o campo `token` garante que só o dono libere o lock.
 */
export interface IUserLock {
  _id: string
  token: string
  expiresAt: Date
}

const userLockSchema = new Schema<IUserLock>(
  {
    _id: { type: String, required: true },
    token: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
)

// Limpeza automática de locks vencidos (a aquisição também assume lock expirado).
userLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

const tb_userLocks = mongoose.model<IUserLock>('tb_userLocks', userLockSchema)

export default tb_userLocks
