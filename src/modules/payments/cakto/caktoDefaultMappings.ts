import { v4 as uuidv4 } from 'uuid'
import tb_caktoMappings from '../../../domains/schemas/tb_caktoMappings.ts'
import tb_appMigrations from '../../../domains/schemas/tb_appMigrations.ts'
import type { CaktoMappingKind } from './caktoPlanResolver.ts'

export interface DefaultCaktoMapping {
  kind: CaktoMappingKind
  /** `offer.id` (short id da oferta no webhook) ou `product.id` (UUID do produto). */
  externalId: string
  planCode: 'criador' | 'pro' | 'agencia'
  label: string
  /** Link de checkout Cakto correspondente (documentação/painel). */
  checkoutUrl: string
}

/**
 * Mapeamentos iniciais dos 3 planos DMGo na Cakto (20/12/2026).
 * O webhook resolve o plano por `tb_caktoMappings` (oferta tem prioridade sobre
 * produto). Cadastramos os dois IDs de cada plano porque o payload pode trazer
 * `offer.id` (short id, ex.: vfad4pv) e/ou `product.id` (UUID do produto).
 * O admin pode editar/desativar/excluir tudo em `/gestao` → Fila e webhooks.
 */
export const DEFAULT_CAKTO_MAPPINGS: readonly DefaultCaktoMapping[] = [
  {
    kind: 'offer',
    externalId: 'vfad4pv',
    planCode: 'criador',
    label: 'dmgo-Criador (oferta)',
    checkoutUrl: 'https://pay.cakto.com.br/vfad4pv_1515405',
  },
  {
    kind: 'product',
    externalId: '8c521471-a9a0-407e-8a76-d9030530e3d9',
    planCode: 'criador',
    label: 'dmgo-Criador (produto)',
    checkoutUrl: 'https://pay.cakto.com.br/vfad4pv_1515405',
  },
  {
    kind: 'offer',
    externalId: 'yovsxai',
    planCode: 'pro',
    label: 'dmgo-Pro (oferta)',
    checkoutUrl: 'https://pay.cakto.com.br/yovsxai_1515432',
  },
  {
    kind: 'product',
    externalId: '1d27bc31-a4c5-401f-9afc-40b2c7dbfc84',
    planCode: 'pro',
    label: 'dmgo-Pro (produto)',
    checkoutUrl: 'https://pay.cakto.com.br/yovsxai_1515432',
  },
  {
    kind: 'offer',
    externalId: 'xf3pcdd',
    planCode: 'agencia',
    label: 'dmgo-Agência (oferta)',
    checkoutUrl: 'https://pay.cakto.com.br/xf3pcdd_1515453',
  },
  {
    kind: 'product',
    externalId: '33d7da20-745c-4dcd-8a04-4e1beac5f7bf',
    planCode: 'agencia',
    label: 'dmgo-Agência (produto)',
    checkoutUrl: 'https://pay.cakto.com.br/xf3pcdd_1515453',
  },
]

export const DEFAULT_CAKTO_MAPPINGS_MIGRATION_KEY = 'cakto-default-mappings-dmgo-v1'

/**
 * Insere os mapeamentos padrão UMA única vez por banco (marcador em
 * `tb_appMigrations`). Se o admin editar/desativar/excluir depois, o boot não
 * recria nem sobrescreve. Mapeamentos já existentes com o mesmo (kind,
 * externalId) são preservados.
 */
export async function ensureDefaultCaktoMappings(): Promise<void> {
  const applied = await tb_appMigrations
    .findOne({ key: DEFAULT_CAKTO_MAPPINGS_MIGRATION_KEY })
    .lean()
  if (applied) return

  const now = new Date()
  for (const mapping of DEFAULT_CAKTO_MAPPINGS) {
    await tb_caktoMappings.updateOne(
      { kind: mapping.kind, externalId: mapping.externalId },
      {
        $setOnInsert: {
          id: uuidv4(),
          kind: mapping.kind,
          externalId: mapping.externalId,
          planCode: mapping.planCode,
          label: mapping.label,
          active: true,
        },
      },
      { upsert: true },
    )
  }

  await tb_appMigrations.updateOne(
    { key: DEFAULT_CAKTO_MAPPINGS_MIGRATION_KEY },
    { $setOnInsert: { key: DEFAULT_CAKTO_MAPPINGS_MIGRATION_KEY, appliedAt: now } },
    { upsert: true },
  )
}
