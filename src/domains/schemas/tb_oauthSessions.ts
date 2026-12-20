import { Schema } from 'mongoose'
import { v4 as uuidv4 } from 'uuid'
import mongoose from '../../providers/mongoose.ts'

export type OAuthCandidatePlatform = 'INSTAGRAM' | 'FACEBOOK'

/**
 * Candidato a conta social descoberto no OAuth da Meta. O token fica
 * criptografado (AES-256-GCM) desde a criação da sessão e nunca é retornado.
 */
export interface IOAuthCandidateStored {
  key: string
  platform: OAuthCandidatePlatform
  externalId: string
  username: string
  name: string
  pageId: string | null
  pageName: string | null
  accessTokenEnc: string
  tokenExpiresAt: Date | null
  metadata: Record<string, unknown>
}

/**
 * Sessão temporária (TTL curto) entre o callback OAuth e a escolha das contas
 * pelo usuário no front. Uso único: é apagada ao completar ou cancelar, e o
 * MongoDB remove sessões expiradas pelo índice TTL em `expiresAt`.
 */
export interface IOAuthSession {
  id: string
  userId: string
  provider: 'meta'
  candidates: IOAuthCandidateStored[]
  expiresAt: Date
  createdAt: Date
  updatedAt: Date
}

const candidateSchema = new Schema<IOAuthCandidateStored>(
  {
    key: { type: String, required: true },
    platform: { type: String, enum: ['INSTAGRAM', 'FACEBOOK'], required: true },
    externalId: { type: String, required: true },
    username: { type: String, required: true },
    name: { type: String, default: '' },
    pageId: { type: String, default: null },
    pageName: { type: String, default: null },
    accessTokenEnc: { type: String, required: true },
    tokenExpiresAt: { type: Date, default: null },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { _id: false },
)

const oauthSessionSchema = new Schema<IOAuthSession>(
  {
    id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
    userId: { type: String, required: true, index: true },
    provider: { type: String, enum: ['meta'], default: 'meta' },
    candidates: { type: [candidateSchema], default: [] },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
)

// TTL: o MongoDB remove sessões expiradas; a API também valida `expiresAt`.
oauthSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

const tb_oauthSessions = mongoose.model<IOAuthSession>('tb_oauthSessions', oauthSessionSchema)

export default tb_oauthSessions
