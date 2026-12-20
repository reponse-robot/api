import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export const CAKTO_EVENT_STATUS = {
  RECEIVED: 'RECEIVED',
  PROCESSED: 'PROCESSED',
  FAILED: 'FAILED',
  IGNORED: 'IGNORED',
} as const
export type CaktoEventStatus = (typeof CAKTO_EVENT_STATUS)[keyof typeof CAKTO_EVENT_STATUS]
export const CAKTO_EVENT_STATUSES = Object.values(CAKTO_EVENT_STATUS)

export interface ICaktoEvent {
  caktoEventId: string
  /** Chave idempotente derivada (a Cakto não envia id de evento). */
  providerEventKey: string
  /** Nome do evento (`purchase_approved`, `subscription_canceled`, ...). */
  event: string
  orderId: string | null
  orderStatus: string | null
  email: string | null
  productId: string | null
  productName: string | null
  offerId: string | null
  amount: number | null
  /** Plano resolvido pelo mapeamento local (null quando não mapeado/ignorado). */
  planCode: string | null
  status: CaktoEventStatus
  attempts: number
  lastError: string | null
  /** `data` reduzido pela allowlist (sem segredo, documento, telefone, endereço ou cartão). */
  payload: Record<string, unknown>
  /** Reserva temporária do processamento (evita aplicar o mesmo evento em paralelo). */
  processingAt: Date | null
  /** Token de posse do claim atual (muda a cada claim; impede worker antigo sobrescrever). */
  claimToken: string | null
  receivedAt: Date
  processedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

// Log idempotente do webhook da Cakto (docs/INTEGRACAO_CAKTO.md).
// `providerEventKey` é único: reentregas do mesmo evento/pedido não aplicam o
// efeito duas vezes. O payload é SOMENTE a allowlist sanitizada.
const tb_caktoEvents = mongoose.model<ICaktoEvent>(
  'tb_caktoEvents',
  new Schema(
    {
      caktoEventId: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      providerEventKey: { type: String, required: true, unique: true },
      event: { type: String, required: true, trim: true },
      orderId: { type: String, default: null },
      orderStatus: { type: String, default: null },
      email: { type: String, default: null, lowercase: true, trim: true },
      productId: { type: String, default: null },
      productName: { type: String, default: null },
      offerId: { type: String, default: null },
      amount: { type: Number, default: null },
      planCode: { type: String, default: null, lowercase: true, trim: true },
      status: {
        type: String,
        enum: [...CAKTO_EVENT_STATUSES],
        default: CAKTO_EVENT_STATUS.RECEIVED,
        index: true,
      },
      attempts: { type: Number, default: 0 },
      lastError: { type: String, default: null },
      payload: { type: Schema.Types.Mixed, default: {} },
      processingAt: { type: Date, default: null },
      claimToken: { type: String, default: null },
      receivedAt: { type: Date, default: () => new Date() },
      processedAt: { type: Date, default: null },
    },
    { timestamps: true },
  ),
)

tb_caktoEvents.schema.index({ status: 1, receivedAt: -1 })
tb_caktoEvents.schema.index({ event: 1, receivedAt: -1 })
tb_caktoEvents.schema.index({ orderId: 1 })
tb_caktoEvents.schema.index({ email: 1 })
tb_caktoEvents.schema.index({ receivedAt: 1 })

export default tb_caktoEvents
