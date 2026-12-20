import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export interface IWebhookEvent {
  id: string
  provider: string
  providerEventId: string
  type: string
  payload: Record<string, unknown>
  /** Reserva temporária de processamento: evita aplicar o mesmo evento em paralelo. */
  processingAt: Date | null
  processedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

// Log idempotente de webhooks de pagamento/assinatura. O par
// (provider, providerEventId) é único: o provedor pode reentregar o mesmo
// evento em caso de timeout e o efeito não pode rodar duas vezes.
const tb_webhookEvents = mongoose.model<IWebhookEvent>(
  'tb_webhookEvents',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      provider: { type: String, required: true, trim: true, lowercase: true },
      providerEventId: { type: String, required: true, trim: true },
      type: { type: String, required: true, trim: true },
      payload: { type: Schema.Types.Mixed, default: {} },
      processingAt: { type: Date, default: null },
      processedAt: { type: Date, default: null },
    },
    { timestamps: true },
  ),
)

tb_webhookEvents.schema.index({ provider: 1, providerEventId: 1 }, { unique: true })
tb_webhookEvents.schema.index({ createdAt: -1 })

export default tb_webhookEvents
