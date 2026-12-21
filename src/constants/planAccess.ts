// ============================================================================
// Regras de plano compartilhadas pela API do DMGo.
// Códigos comerciais vendidos: criador, pro e agencia (máximo de 3 planos,
// todos pagos). O código `free` é mantido apenas como SENTINELA INTERNA de
// "sem plano / sem acesso" (usuário novo, assinatura revogada ou vencida) —
// ele NÃO é um plano gratuito e não existe mais no catálogo comercial.
// Os nomes antigos (`plus` e `basic`) são normalizados para `criador`.
// ============================================================================

export const NO_PLAN_CODE = 'free'
export const PAID_PLAN_CODES = ['criador', 'pro', 'agencia'] as const
export type PaidPlanCode = (typeof PAID_PLAN_CODES)[number]
export const PLAN_CODES = [NO_PLAN_CODE, ...PAID_PLAN_CODES] as const
export type PlanCode = (typeof PLAN_CODES)[number]

/** Máximo de planos comerciais ativos no catálogo. */
export const MAX_ACTIVE_PLANS = 3

/** Normaliza o plano salvo no usuário (legado `plus`/`basic` → `criador`). */
export function normalizePlanCode(value: string | null | undefined): string {
  const code = String(value ?? '').trim().toLowerCase()
  if (!code) return NO_PLAN_CODE
  if (code === 'plus' || code === 'basic') return 'criador'
  return code
}

/** Códigos antigos que representam o mesmo plano do ponto de vista comercial. */
export function legacyPlanCodes(value: string | null | undefined): string[] {
  const code = normalizePlanCode(value)
  if (code === 'criador') return ['criador', 'basic', 'plus']
  return [code]
}

/** Plano pago: qualquer código diferente do sentinela `free` (sem plano). */
export function isPaidPlan(value: string | null | undefined): boolean {
  return normalizePlanCode(value) !== NO_PLAN_CODE
}

/**
 * Catálogo de RECURSOS que um plano pode liberar dentro da plataforma.
 * A chave é estável (usada no banco e na API); o valor é o rótulo humano.
 */
export const PLAN_RESOURCE_LABELS = {
  automations: 'Automações de comentário e DM',
  socialAccounts: 'Contas sociais conectadas',
  shortLinks: 'Links curtos e rastreamento de cliques',
  analytics: 'Relatórios e métricas avançadas',
  tiktokBeta: 'TikTok (beta)',
  store: 'Loja de serviços',
  broadcasts: 'Disparos em lote para contatos',
  exportData: 'Exportação completa de dados',
} as const

export type PlanResource = keyof typeof PLAN_RESOURCE_LABELS
export const PLAN_RESOURCE_KEYS = Object.keys(PLAN_RESOURCE_LABELS) as PlanResource[]

export type PlanResources = Record<PlanResource, boolean>

/**
 * Matriz de acesso por nível, adaptada do modelo da ferramenta mais conhecida
 * do mercado (ManyChat): o plano de entrada já entrega a operação completa de
 * comentário → resposta pública + DM; os planos superiores liberam volume,
 * mais contas, relatórios avançados, exportação e recursos beta.
 *
 * - Sem plano (`free` sentinela): NENHUM recurso liberado (paywall).
 * - Criador (R$ 39,90): 5.000 execuções/mês, 1 conta, automações, links
 *   curtos e loja; sem analytics avançado, exportação ou TikTok beta.
 * - Pro (R$ 89,90): 25.000 execuções/mês, até 3 contas, analytics avançado,
 *   exportação completa e TikTok beta (quando liberado).
 * - Agência (R$ 179,90): 100.000 execuções/mês, até 5 contas e tudo do Pro.
 */
const NO_ACCESS_RESOURCES: PlanResources = {
  automations: false,
  socialAccounts: false,
  shortLinks: false,
  analytics: false,
  tiktokBeta: false,
  store: false,
  broadcasts: false,
  exportData: false,
}

const CRIADOR_RESOURCES: PlanResources = {
  automations: true,
  socialAccounts: true,
  shortLinks: true,
  analytics: false,
  tiktokBeta: false,
  store: true,
  broadcasts: false,
  exportData: false,
}

const PRO_RESOURCES: PlanResources = {
  ...CRIADOR_RESOURCES,
  analytics: true,
  broadcasts: true,
  exportData: true,
}

const AGENCIA_RESOURCES: PlanResources = {
  ...PRO_RESOURCES,
}

/** Cotas mensais de execuções (1 execução = 1 comentário processado). */
export const DEFAULT_PLAN_QUOTA: Record<PlanCode, number> = {
  [NO_PLAN_CODE]: 0,
  criador: 3_000,
  pro: 15_000,
  agencia: 100_000,
}

/** Limite de contas sociais conectadas por plano (Instagram/Facebook). */
export const DEFAULT_PLAN_MAX_ACCOUNTS: Record<PlanCode, number> = {
  [NO_PLAN_CODE]: 0,
  criador: 1,
  pro: 3,
  agencia: 5,
}

/** Preço mensal de referência em reais (o admin pode alterar no painel). */
export const DEFAULT_PLAN_PRICE: Record<PlanCode, number> = {
  [NO_PLAN_CODE]: 0,
  criador: 29.9,
  pro: 69.9,
  agencia: 149.9,
}

/** Recursos padrão por nível (o admin pode sobrescrever no painel). */
export function defaultResourcesForPlan(value: string | null | undefined): PlanResources {
  const code = normalizePlanCode(value)
  if (code === 'agencia') return { ...AGENCIA_RESOURCES }
  if (code === 'pro') return { ...PRO_RESOURCES }
  if (code === 'criador') return { ...CRIADOR_RESOURCES }
  return { ...NO_ACCESS_RESOURCES }
}

/** Versão da matriz de quotas/recursos. Subir esse número força a migração nos planos. */
export const PLAN_MATRIX_VERSION = 9

export function defaultQuotaForPlan(value: string | null | undefined): number {
  const code = normalizePlanCode(value) as PlanCode
  return DEFAULT_PLAN_QUOTA[code] ?? DEFAULT_PLAN_QUOTA.criador
}

export function defaultMaxAccountsForPlan(value: string | null | undefined): number {
  const code = normalizePlanCode(value) as PlanCode
  return DEFAULT_PLAN_MAX_ACCOUNTS[code] ?? DEFAULT_PLAN_MAX_ACCOUNTS.criador
}

export function defaultPriceForPlan(value: string | null | undefined): number {
  const code = normalizePlanCode(value) as PlanCode
  return DEFAULT_PLAN_PRICE[code] ?? DEFAULT_PLAN_PRICE.criador
}

/** Chamada curta do plano, mostrada abaixo do nome. */
export function defaultTaglineForPlan(value: string | null | undefined): string {
  const code = normalizePlanCode(value)
  if (code === 'agencia') return 'Para quem gerencia várias contas e lançamentos.'
  if (code === 'pro') return 'Para criadores e negócios que já vivem de Instagram.'
  if (code === 'criador') return 'Para começar a responder todo comentário no automático.'
  return ''
}

/** Texto de recursos mostrado no card do plano (apenas o que já está disponível). */
export function defaultFeaturesForPlan(value: string | null | undefined): string[] {
  const code = normalizePlanCode(value)
  if (code === 'agencia') {
    return [
      'Tudo do Pro',
      '100.000 execuções por mês',
      'Até 5 contas de clientes em um só painel',
      'Relatórios avançados e exportação completa',
      'Disparos em lote em ritmo seguro (lotes de até 100, intervalo estimado de 15 a 30 min)',
      'Ideal para agências e gestão de múltiplas contas',
    ]
  }
  if (code === 'pro') {
    return [
      'Tudo do Criador',
      '15.000 execuções por mês',
      'Até 3 contas sociais conectadas',
      'Relatórios avançados e exportação completa',
      'Disparos em lote em ritmo seguro (lotes de até 100, intervalo estimado de 15 a 30 min)',
      'Ideal para criadores em crescimento',
    ]
  }
  if (code === 'criador') {
    return [
      '3.000 execuções por mês',
      '1 conta Instagram ou Facebook conectada',
      'Automações ilimitadas de comentário → resposta pública + DM',
      'Post específico por link ou seletor de posts recentes',
      'Links curtos com contagem de cliques',
      'Spintax, cooldown e loja de serviços incluídos',
    ]
  }
  return []
}

/** Garante que o mapa tenha todas as chaves, sem confiar em dados parciais. */
export function fillPlanResources(
  partial: Partial<Record<string, boolean>> | null | undefined,
  fallback: PlanResources,
): PlanResources {
  const result = { ...fallback }
  if (!partial) return result
  for (const resource of PLAN_RESOURCE_KEYS) {
    const value = partial[resource]
    if (typeof value === 'boolean') result[resource] = value
  }
  return result
}

export type QuotaState = 'none' | 'ok' | 'warning' | 'critical' | 'exceeded'

/** Percentual de uso da cota mensal (0–100, uma casa decimal). */
export function quotaUsagePercentFor(used: number, quota: number): number {
  if (!Number.isFinite(quota) || quota <= 0) return 0
  const safeUsed = Number.isFinite(used) && used > 0 ? used : 0
  return Math.min(100, Math.max(0, Math.round((safeUsed / quota) * 1000) / 10))
}

/**
 * Estado da cota no estilo ManyChat (alertas em 70%, 90% e 100%), porém com
 * teto rígido: ao atingir 100% novas execuções são ignoradas/registradas como
 * SKIPPED_QUOTA até o próximo ciclo ou upgrade (sem cobrança surpresa).
 */
export function quotaStateFor(used: number, quota: number): QuotaState {
  if (!Number.isFinite(quota) || quota <= 0) return 'none'
  const safeUsed = Number.isFinite(used) && used > 0 ? used : 0
  const percent = (safeUsed / quota) * 100
  if (percent >= 100) return 'exceeded'
  if (percent >= 90) return 'critical'
  if (percent >= 70) return 'warning'
  return 'ok'
}

/** Rótulo amigável do plano para e-mails e avisos internos. */
export function planLabel(value: string | null | undefined): string {
  const code = normalizePlanCode(value)
  if (code === 'criador') return 'Criador'
  if (code === 'pro') return 'Pro'
  if (code === 'agencia') return 'Agência'
  if (code === NO_PLAN_CODE) return 'Sem plano'
  return code.charAt(0).toUpperCase() + code.slice(1)
}
