// ============================================================================
// Resolução do PLANO de um pedido Cakto pelo catálogo local (tb_caktoMappings).
//
// Regras:
//   • `offer.id` tem prioridade sobre `product.id`;
//   • só mapeamentos ATIVOS contam;
//   • só os 3 planos pagos do Comentou são aceitos (`criador`, `pro`, `agencia`);
//   • o plano NUNCA vem do nome do produto nem do valor pago;
//   • sem mapeamento ativo → null (fail-closed: evento FAILED, nada concedido).
// ============================================================================

export const CAKTO_PAID_PLAN_CODES = ['criador', 'pro', 'agencia'] as const
export type CaktoPaidPlanCode = (typeof CAKTO_PAID_PLAN_CODES)[number]

export function isAllowedCaktoPlanCode(value: string | null | undefined): value is CaktoPaidPlanCode {
  const code = String(value ?? '').trim().toLowerCase()
  return (CAKTO_PAID_PLAN_CODES as readonly string[]).includes(code)
}

export function normalizeCaktoPlanCode(value: string | null | undefined): string {
  return String(value ?? '').trim().toLowerCase()
}

export type CaktoMappingKind = 'product' | 'offer'

export interface CaktoMappingLookup {
  findActiveMapping(
    kind: CaktoMappingKind,
    externalId: string,
  ): Promise<{ planCode: string } | null>
}

export interface ResolvedCaktoPlan {
  planCode: CaktoPaidPlanCode
  source: 'offer' | 'product'
  externalId: string
}

export async function resolveCaktoPlan(
  ids: { productId: string | null; offerId: string | null },
  lookup: CaktoMappingLookup,
): Promise<ResolvedCaktoPlan | null> {
  // 1) Oferta tem prioridade (é o id curto do link de checkout).
  if (ids.offerId) {
    const offerMapping = await lookup.findActiveMapping('offer', ids.offerId)
    if (offerMapping) {
      const planCode = normalizeCaktoPlanCode(offerMapping.planCode)
      if (!isAllowedCaktoPlanCode(planCode)) return null
      return { planCode, source: 'offer', externalId: ids.offerId }
    }
  }

  // 2) Produto como fallback.
  if (ids.productId) {
    const productMapping = await lookup.findActiveMapping('product', ids.productId)
    if (productMapping) {
      const planCode = normalizeCaktoPlanCode(productMapping.planCode)
      if (!isAllowedCaktoPlanCode(planCode)) return null
      return { planCode, source: 'product', externalId: ids.productId }
    }
  }

  return null
}
