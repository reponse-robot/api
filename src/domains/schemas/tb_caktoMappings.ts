import { Schema } from 'mongoose'
import mongoose from '../../providers/mongoose.ts'
import { v4 as uuidv4 } from 'uuid'

export type CaktoMappingKind = 'product' | 'offer'
export const CAKTO_MAPPING_KINDS: readonly CaktoMappingKind[] = ['product', 'offer']

export interface ICaktoMapping {
  id: string
  /** `product.id` ou `offer.id` da Cakto, conforme `kind`. */
  externalId: string
  kind: CaktoMappingKind
  /**
   * Plano concedido (`criador`, `pro`, `agencia`). O plano NUNCA vem do nome ou
   * do valor pago — vem deste mapeamento local, validado contra `tb_plans`.
   */
  planCode: string
  label: string
  active: boolean
  createdAt: Date
  updatedAt: Date
}

// Catálogo local de mapeamento produto/oferta Cakto → plano do Comentou.
// Índice único por (kind, externalId). Na resolução, `offer` tem prioridade
// sobre `product`; sem mapeamento ativo o evento fica FAILED (unmapped-product).
const tb_caktoMappings = mongoose.model<ICaktoMapping>(
  'tb_caktoMappings',
  new Schema(
    {
      id: { type: String, required: true, unique: true, default: () => uuidv4() as string },
      externalId: { type: String, required: true, trim: true },
      kind: { type: String, enum: [...CAKTO_MAPPING_KINDS], default: 'product' },
      planCode: { type: String, required: true, lowercase: true, trim: true },
      label: { type: String, default: '', trim: true },
      active: { type: Boolean, default: true },
    },
    { timestamps: true },
  ),
)

tb_caktoMappings.schema.index({ kind: 1, externalId: 1 }, { unique: true })
tb_caktoMappings.schema.index({ planCode: 1 })

export default tb_caktoMappings
