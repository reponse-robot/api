import tb_plans from '../../domains/schemas/tb_plans.ts'
import tb_products from '../../domains/schemas/tb_products.ts'
import tb_users from '../../domains/schemas/tb_users.ts'
import {
  NO_PLAN_CODE,
  PAID_PLAN_CODES,
  PLAN_MATRIX_VERSION,
  defaultFeaturesForPlan,
  defaultMaxAccountsForPlan,
  defaultPriceForPlan,
  defaultQuotaForPlan,
  defaultResourcesForPlan,
  defaultTaglineForPlan,
  fillPlanResources,
  normalizePlanCode,
  type PlanResources,
} from '../../constants/planAccess.ts'

let planMigrationDone = false

// Textos antigos de features que devem ser atualizados sem bump de matriz
// (o intervalo de disparos passou a ser exibido como estimativa de 15 a 30 min).
const LEGACY_FEATURE_TEXT: Record<string, string> = {
  'Disparos em lote em ritmo seguro (100 contatos a cada 15 min)':
    'Disparos em lote em ritmo seguro (lotes de até 100, intervalo estimado de 15 a 30 min)',
}

/**
 * Ajustes idempotentes do catálogo de planos:
 * - `plus` e `basic` (nomes antigos) viram `criador`;
 * - migra `entitlements.exportData` para o mapa `resources`;
 * - move contas antigas para o código novo;
 * - aplica a matriz de recursos/quotas do DMGo uma vez por versão.
 */
export async function migratePlanCatalog(): Promise<void> {
  if (planMigrationDone) return
  planMigrationDone = true

  const [plus, basic, criador] = await Promise.all([
    tb_plans.findOne({ code: 'plus' }).lean(),
    tb_plans.findOne({ code: 'basic' }).lean(),
    tb_plans.findOne({ code: 'criador' }).lean(),
  ])

  // `plus` vira `criador` se for possível; senão fica arquivado.
  for (const legacy of [plus, basic]) {
    if (!legacy) continue
    if (!criador) {
      await tb_plans.updateOne(
        { id: legacy.id },
        { $set: { code: 'criador', name: 'Criador', matrixVersion: 0 } },
      )
      break
    }
    await tb_plans.updateOne(
      { id: legacy.id },
      { $set: { name: `${legacy.name} (legado)`, active: false } },
    )
  }

  await tb_users.updateMany({ plan: { $in: ['plus', 'basic'] } }, { $set: { plan: 'criador' } })

  // Matriz de acesso do produto (Criador/Pro/Agência; sem plano Free). Roda uma vez por versão.
  await applyPlanAccessMatrix()

  // Preenche todos os recursos e remove o campo antigo.
  const plans = await tb_plans.find().lean()
  for (const plan of plans) {
    const legacy = (plan as unknown as { entitlements?: { exportData?: boolean } }).entitlements
      ?.exportData
    const existing = (plan as unknown as { resources?: Record<string, boolean> }).resources
    const fallback = defaultResourcesForPlan(plan.code)
    const base: PlanResources =
      typeof legacy === 'boolean' ? { ...fallback, exportData: legacy } : fallback
    const resources = fillPlanResources(existing, base)
    const currentFeatures = plan.features ?? []
    const features = currentFeatures.map((feature) => LEGACY_FEATURE_TEXT[feature] ?? feature)
    const featuresChanged = features.some((feature, index) => feature !== currentFeatures[index])

    await tb_plans.updateOne(
      { id: plan.id },
      { $set: { resources, ...(featuresChanged ? { features } : {}) } },
    )
    await tb_plans.collection.updateOne({ id: plan.id }, { $unset: { entitlements: '' } })
  }
}

/**
 * Aplica a matriz de recursos/quotas por plano quando a versão muda.
 * É idempotente: planos já migrados são ignorados.
 */
async function applyPlanAccessMatrix(): Promise<void> {
  const managed = [...PAID_PLAN_CODES]
  const stale = await tb_plans
    .find({
      code: { $in: managed },
      $or: [{ matrixVersion: { $lt: PLAN_MATRIX_VERSION } }, { matrixVersion: { $exists: false } }],
    })
    .lean()

  for (const plan of stale) {
    await tb_plans.updateOne(
      { id: plan.id },
      {
        $set: {
          resources: defaultResourcesForPlan(plan.code),
          features: defaultFeaturesForPlan(plan.code),
          tagline: defaultTaglineForPlan(plan.code),
          priceMonthly: defaultPriceForPlan(plan.code),
          monthlyQuota: defaultQuotaForPlan(plan.code),
          maxSocialAccounts: defaultMaxAccountsForPlan(plan.code),
          highlight: plan.code === 'pro',
          matrixVersion: PLAN_MATRIX_VERSION,
        },
      },
    )
  }

  // O antigo plano Free sai do catálogo comercial: `free` passa a ser apenas
  // o sentinela interno de "sem plano / sem acesso".
  await tb_plans.deleteMany({ code: NO_PLAN_CODE })

  const seedPlan = (code: string, position: number) =>
    tb_plans.create({
      code,
      name: code === 'agencia' ? 'Agência' : code === 'criador' ? 'Criador' : 'Pro',
      tagline: defaultTaglineForPlan(code),
      priceMonthly: defaultPriceForPlan(code),
      features: defaultFeaturesForPlan(code),
      resources: defaultResourcesForPlan(code),
      monthlyQuota: defaultQuotaForPlan(code),
      maxSocialAccounts: defaultMaxAccountsForPlan(code),
      matrixVersion: PLAN_MATRIX_VERSION,
      highlight: code === 'pro',
      position,
      active: true,
    })

  const existingCount = await tb_plans.countDocuments()
  if (existingCount === 0) {
    // Banco novo: cria os três planos comerciais.
    for (const [index, code] of managed.entries()) await seedPlan(code, index)
  } else if (stale.length > 0) {
    // Migração de catálogo antigo: garante os três planos comerciais uma vez.
    for (const code of managed) {
      const exists = await tb_plans.findOne({ code }).lean()
      if (exists) continue
      const position = managed.indexOf(code)
      await seedPlan(code, position)
    }
  }
}

/**
 * Catálogo inicial do DMGo. Só insere serviços quando a coleção está
 * vazia, então nada é sobrescrito depois que o admin edita os itens.
 */
export async function ensureCatalogSeed(): Promise<void> {
  await migratePlanCatalog()

  const productCount = await tb_products.countDocuments()
  if (productCount === 0) {
    await tb_products.insertMany([
      {
        slug: 'mentoria-comentarios-que-vendem',
        type: 'course',
        title: 'Comentários que vendem',
        summary: 'Aprenda a transformar comentários em DMs e vendas no automático.',
        description:
          'Curso gravado em 5 módulos curtos: oferta, palavras-chave, roteiro de DM, spintax humanizado e como medir resultados sem parecer robô.',
        price: 197,
        compareAtPrice: 297,
        durationLabel: '3 horas de vídeo',
        formatLabel: 'Online, acesso por 12 meses',
        includes: ['5 módulos em vídeo', 'Biblioteca de spintax', 'Checklist de configuração', 'Certificado'],
        accessUrl: null,
        featured: true,
        active: true,
        position: 0,
      },
      {
        slug: 'setup-acompanhado-dmgo',
        type: 'orientation',
        title: 'Setup acompanhado (60 min)',
        summary: 'Uma sessão ao vivo para conectar suas contas e montar as primeiras automações.',
        description:
          'Videochamada de 60 minutos para revisar conexão com Instagram/Facebook, criar automações, links curtos e regras de cota.',
        price: 297,
        compareAtPrice: null,
        durationLabel: '60 minutos',
        formatLabel: 'Videochamada ao vivo',
        includes: ['Sessão de 60 min', 'Gravação da chamada', 'Plano de automações personalizado'],
        accessUrl: null,
        featured: true,
        active: true,
        position: 1,
      },
      {
        slug: 'acompanhamento-mensal-criador',
        type: 'mentorship',
        title: 'Acompanhamento mensal (3 meses)',
        summary: 'Encontros mensais e canal direto para otimizar suas automações.',
        description:
          'Três encontros de 45 minutos, um por mês, com metas de conversão entre as sessões e suporte por mensagem durante o período.',
        price: 897,
        compareAtPrice: 1_197,
        durationLabel: '3 meses',
        formatLabel: 'Online + suporte por mensagem',
        includes: ['3 encontros mensais', 'Revisão de automações', 'Suporte por mensagem', 'Metas entre sessões'],
        accessUrl: null,
        featured: false,
        active: true,
        position: 2,
      },
      {
        slug: 'consultoria-automacao-instagram',
        type: 'consulting',
        title: 'Consultoria de automação para Instagram',
        summary: 'Diagnóstico do funil e plano de automação sob medida para a sua conta.',
        description:
          'Análise da conta, dos comentários e das DMs atuais, com entrega de um plano de automação, palavras-chave e roteiros de mensagem.',
        price: 1_200,
        compareAtPrice: null,
        durationLabel: '2 encontros',
        formatLabel: 'Online + relatório',
        includes: ['Diagnóstico da conta', 'Plano de automação', '2 encontros de 60 min', 'Relatório em PDF'],
        accessUrl: null,
        featured: false,
        active: true,
        position: 3,
      },
    ])
  }
}

/** Códigos legados que representam o mesmo plano do ponto de vista comercial. */
export function legacyCodesForPlan(code: string): string[] {
  const normalized = normalizePlanCode(code)
  return normalized === 'criador' ? ['criador', 'basic', 'plus'] : [normalized]
}
