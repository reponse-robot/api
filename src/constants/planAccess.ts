// ============================================================================
// Regras de plano compartilhadas pela API do Comentou.
// O código do plano é um slug livre no banco, mas estes são os níveis vendidos
// hoje: free (grátis), criador, pro e agencia. Os nomes antigos (`plus` e
// `basic`, herdados da primeira versão do produto) são normalizados para
// `criador` em qualquer leitura para não quebrar contas existentes.
// ============================================================================

export const PLAN_CODES = ['free', 'criador', 'pro', 'agencia'] as const
export type PlanCode = (typeof PLAN_CODES)[number]

/** Normaliza o plano salvo no usuário (legado `plus`/`basic` → `criador`). */
export function normalizePlanCode(value: string | null | undefined): string {
  const code = String(value ?? '').trim().toLowerCase()
  if (!code) return 'free'
  if (code === 'plus' || code === 'basic') return 'criador'
  return code
}

/** Códigos antigos que representam o mesmo plano do ponto de vista comercial. */
export function legacyPlanCodes(value: string | null | undefined,): string[] {
  const code = normalizePlanCode(value)
  if (code === 'criador') return ['criador', 'basic', 'plus']
  return [code]
}

/** Plano pago: qualquer nível diferente de `free` (inclui planos customizados). */
export function isPaidPlan(value: string | null | undefined): boolean {
  return normalizePlanCode(value) !== 'free'
}

/**
 * Catálogo de RECURSOS que um plano pode liberar dentro da plataforma.
 * A chave é estável (usada no banco e na API); o valor é o rótulo humano.
 */
export const PLAN_RESOURCE_LABELS = {
  automations: 'Automações de comentário e DM',
  socialAccounts: 'Contas sociais conectadas',
  shortLinks: 'Links curtos e rastreamento de cliques',
  analytics: 'Relatórios e métricas',
  tiktokBeta: 'TikTok (beta)',
  store: 'Loja de serviços',
  exportData: 'Exportação de dados',
} as const

export type PlanResource = keyof typeof PLAN_RESOURCE_LABELS
export const PLAN_RESOURCE_KEYS = Object.keys(PLAN_RESOURCE_LABELS) as PlanResource[]

export type PlanResources = Record<PlanResource, boolean>

/**
 * Matriz de acesso por nível, definida pelo produto:
 * - Free: automações, uma conta social, links curtos e loja; sem métricas avançadas nem exportação;
 * - Criador: tudo do Free + relatórios e exportação;
 * - Pro: tudo do Criador + TikTok em beta;
 * - Agência: tudo, com até 5 contas sociais e TikTok beta.
 * A loja fica aberta em todos os planos, porque é onde o usuário contrata serviços.
 */
const FREE_RESOURCES: PlanResources = {
  automations: true,
  socialAccounts: true,
  shortLinks: true,
  analytics: false,
  tiktokBeta: false,
  store: true,
  exportData: false,
}

const CRIADOR_RESOURCES: PlanResources = {
  ...FREE_RESOURCES,
  analytics: true,
  exportData: true,
}

const PRO_RESOURCES: PlanResources = {
  ...CRIADOR_RESOURCES,
  tiktokBeta: true,
}

const AGENCIA_RESOURCES: PlanResources = {
  ...PRO_RESOURCES,
}

/** Cotas mensais de DMs/ações processadas por plano. */
export const DEFAULT_PLAN_QUOTA: Record<PlanCode, number> = {
  free: 250,
  criador: 5_000,
  pro: 25_000,
  agencia: 100_000,
}

/** Limite de contas sociais conectadas por plano (Instagram/Facebook). */
export const DEFAULT_PLAN_MAX_ACCOUNTS: Record<PlanCode, number> = {
  free: 1,
  criador: 1,
  pro: 3,
  agencia: 5,
}

/** Preço mensal de referência (o admin pode alterar no painel). */
export const DEFAULT_PLAN_PRICE: Record<PlanCode, number> = {
  free: 0,
  criador: 49,
  pro: 99,
  agencia: 199,
}

/** Recursos padrão por nível (o admin pode sobrescrever no painel). */
export function defaultResourcesForPlan(value: string | null | undefined): PlanResources {
  const code = normalizePlanCode(value)
  if (code === 'agencia') return { ...AGENCIA_RESOURCES }
  if (code === 'pro') return { ...PRO_RESOURCES }
  if (code === 'criador') return { ...CRIADOR_RESOURCES }
  return { ...FREE_RESOURCES }
}

/** Versão da matriz de quotas/recursos. Subir esse número força a migração nos planos. */
export const PLAN_MATRIX_VERSION = 5

export function defaultQuotaForPlan(value: string | null | undefined): number {
  const code = normalizePlanCode(value) as PlanCode
  return DEFAULT_PLAN_QUOTA[code] ?? DEFAULT_PLAN_QUOTA.free
}

export function defaultMaxAccountsForPlan(value: string | null | undefined): number {
  const code = normalizePlanCode(value) as PlanCode
  return DEFAULT_PLAN_MAX_ACCOUNTS[code] ?? DEFAULT_PLAN_MAX_ACCOUNTS.free
}

export function defaultPriceForPlan(value: string | null | undefined): number {
  const code = normalizePlanCode(value) as PlanCode
  return DEFAULT_PLAN_PRICE[code] ?? DEFAULT_PLAN_PRICE.free
}

/** Chamada curta do plano, mostrada abaixo do nome. */
export function defaultTaglineForPlan(value: string | null | undefined): string {
  const code = normalizePlanCode(value)
  if (code === 'agencia') return 'Até 5 contas Instagram e Facebook, 100 mil DMs por mês.'
  if (code === 'pro') return '25 mil DMs por mês, 3 contas e TikTok em beta.'
  if (code === 'criador') return '5 mil DMs por mês, relatórios e exportação completa.'
  return '250 DMs por mês para começar a responder comentários no automático.'
}

/** Texto de recursos mostrado no card do plano. */
export function defaultFeaturesForPlan(value: string | null | undefined): string[] {
  const code = normalizePlanCode(value)
  if (code === 'agencia') {
    return [
      'Tudo do Pro',
      'Até 5 contas Instagram e Facebook',
      '100.000 DMs por mês',
      'Relatórios completos e exportação',
      'Suporte prioritário',
    ]
  }
  if (code === 'pro') {
    return [
      'Tudo do Criador',
      'Até 3 contas sociais conectadas',
      '25.000 DMs por mês',
      'TikTok em beta (quando liberado)',
      'Links curtos com rastreamento de cliques',
    ]
  }
  if (code === 'criador') {
    return [
      'Tudo do Free',
      '5.000 DMs por mês',
      'Relatórios e métricas de desempenho',
      'Exportação completa em PDF, CSV e Excel',
      'Rastreamento de cliques nos links',
    ]
  }
  return [
    '250 DMs por mês',
    '1 conta Instagram ou Facebook conectada',
    'Respostas públicas e DM automáticas em comentários',
    'Spintax para variar mensagens',
    'Links curtos com contagem de cliques',
  ]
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

/** Rótulo amigável do plano para e-mails e avisos internos. */
export function planLabel(value: string | null | undefined): string {
  const code = normalizePlanCode(value)
  if (code === 'criador') return 'Criador'
  if (code === 'pro') return 'Pro'
  if (code === 'agencia') return 'Agência'
  if (code === 'free') return 'Free'
  return code.charAt(0).toUpperCase() + code.slice(1)
}
