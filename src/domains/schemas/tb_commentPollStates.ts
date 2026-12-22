import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import type { SocialPlatform } from './tb_socialAccounts.ts'

/**
 * Estado do polling de comentários (fallback para quando o webhook da Meta
 * não entrega eventos reais, ex.: app em modo Desenvolvimento).
 *
 * - `mediaId: '*'` é o documento da conta: guarda `activatedAt` (instante em
 *   que o polling passou a valer para a conta) e o último `lastPolledAt`.
 * - `mediaId: '<id do post>'` é o documento do post: guarda `watermarkAt`, o
 *   instante a partir do qual comentários são considerados novos.
 */
export interface ICommentPollState {
  _id: mongoose.Types.ObjectId
  userId: string
  platform: SocialPlatform
  socialAccountId: string
  accountExternalId: string
  mediaId: string
  activatedAt: Date | null
  watermarkAt: Date | null
  lastPolledAt: Date | null
  lastError: string | null
  createdAt: Date
  updatedAt: Date
}

const tb_commentPollStates = mongoose.model<ICommentPollState>(
  'tb_commentPollState',
  new Schema(
    {
      // Controle por usuário e por post (auditoria/observabilidade).
      userId: { type: String, default: '', index: true },
      platform: { type: String, enum: ['INSTAGRAM', 'FACEBOOK', 'TIKTOK'], required: true },
      socialAccountId: { type: String, required: true },
      accountExternalId: { type: String, required: true },
      // '*' = registro da conta; qualquer outro valor = ID do post.
      mediaId: { type: String, required: true },
      activatedAt: { type: Date, default: null },
      watermarkAt: { type: Date, default: null },
      lastPolledAt: { type: Date, default: null },
      lastError: { type: String, default: null },
    },
    { timestamps: true },
  ),
)

tb_commentPollStates.schema.index(
  { platform: 1, accountExternalId: 1, mediaId: 1 },
  { unique: true },
)

export default tb_commentPollStates
