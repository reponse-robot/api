import { v4 as uuidv4 } from 'uuid'
import tb_caktoMappings, { type ICaktoMapping } from '../../../domains/schemas/tb_caktoMappings.ts'
import type { CaktoMappingKind } from './caktoPlanResolver.ts'

export interface CaktoMappingInput {
  externalId: string
  kind: CaktoMappingKind
  planCode: string
  label: string
}

export interface CaktoMappingUpdate {
  externalId?: string | undefined
  kind?: CaktoMappingKind | undefined
  planCode?: string | undefined
  label?: string | undefined
  active?: boolean | undefined
}

// Repositório do catálogo local de mapeamento produto/oferta Cakto → plano.
export default class CaktoMappingRepository {
  static async findActiveMapping(
    kind: CaktoMappingKind,
    externalId: string,
  ): Promise<{ planCode: string } | null> {
    if (!externalId) return null
    const found = await tb_caktoMappings
      .findOne({ kind, externalId: externalId.trim(), active: true })
      .select({ planCode: 1 })
      .lean()
    return found?.planCode ? { planCode: String(found.planCode) } : null
  }

  static async findByKindAndExternalId(
    kind: CaktoMappingKind,
    externalId: string,
  ): Promise<ICaktoMapping | null> {
    const found = await tb_caktoMappings.findOne({ kind, externalId: externalId.trim() }).lean()
    return (found as ICaktoMapping | null) ?? null
  }

  static async getById(id: string): Promise<ICaktoMapping | null> {
    if (!id) return null
    const found = await tb_caktoMappings.findOne({ id }).lean()
    return (found as ICaktoMapping | null) ?? null
  }

  static async listAll(): Promise<ICaktoMapping[]> {
    const rows = await tb_caktoMappings.find().sort({ kind: 1, externalId: 1, createdAt: -1 }).lean()
    return rows as unknown as ICaktoMapping[]
  }

  static async upsert(input: CaktoMappingInput): Promise<ICaktoMapping> {
    const externalId = input.externalId.trim()
    const now = new Date()
    const updated = await tb_caktoMappings
      .findOneAndUpdate(
        { kind: input.kind, externalId },
        {
          $set: {
            planCode: input.planCode,
            label: input.label,
            active: true,
            updatedAt: now,
          },
          $setOnInsert: {
            id: uuidv4(),
            kind: input.kind,
            externalId,
            createdAt: now,
          },
        },
        { upsert: true, new: true, runValidators: true },
      )
      .lean()
    return updated as unknown as ICaktoMapping
  }

  static async updateById(id: string, patch: CaktoMappingUpdate): Promise<ICaktoMapping | null> {
    const set: Record<string, unknown> = { updatedAt: new Date() }
    if (patch.externalId !== undefined) set['externalId'] = patch.externalId.trim()
    if (patch.kind !== undefined) set['kind'] = patch.kind
    if (patch.planCode !== undefined) set['planCode'] = patch.planCode
    if (patch.label !== undefined) set['label'] = patch.label
    if (patch.active !== undefined) set['active'] = patch.active
    const updated = await tb_caktoMappings
      .findOneAndUpdate({ id }, { $set: set }, { new: true, runValidators: true })
      .lean()
    return (updated as unknown as ICaktoMapping | null) ?? null
  }

  static async deleteById(id: string): Promise<boolean> {
    if (!id) return false
    const result = await tb_caktoMappings.deleteOne({ id })
    return (result.deletedCount ?? 0) > 0
  }
}
