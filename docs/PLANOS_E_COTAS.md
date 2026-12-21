# Planos, recursos e cotas — Comentou (API)

Regras de negócio vivem em `src/constants/planAccess.ts` e `src/modules/plans/planAccessService.ts`.
O detalhamento administrativo está em `ADMINISTRACAO.md`; a análise de mercado que fundamentou as
escolhas está em `../../docs/ANALISE_COMPETIDORES_E_PLANOS.md`.

## 1. Catálogo de planos (matriz v7)

O Comentou tem **exatamente 3 planos comerciais, todos pagos** — não existe plano gratuito.

| Plano | Código | Preço ref. | Execuções/mês | Contas | Recursos extras |
| --- | --- | ---: | ---: | ---: | --- |
| Criador | `criador` | R$ 39,90 | 5.000 | 1 | automações, contas, links curtos, loja |
| Pro (destaque) | `pro` | R$ 89,90 | 25.000 | 3 | + `analytics`, `exportData`, `tiktokBeta` |
| Agência | `agencia` | R$ 179,90 | 100.000 | 5 | tudo do Pro |

- `PLAN_MATRIX_VERSION = 7`. Ao subir esse número, o seed/migração (`catalogSeed.ts`) reaplica preço,
  cota, contas, recursos, benefícios, destaque e tagline padrão nos 3 planos existentes.
- **`free` é apenas o sentinela interno de "sem plano / sem acesso"** (novo cadastro, assinatura
  vencida ou revogada). Não existe documento de plano `free` em `tb_plans`; a migração remove o
  antigo plano Free do catálogo. `defaultResourcesForPlan('free')` retorna todos os recursos
  `false`, cota `0` e máximo de contas `0`.
- `normalizePlanCode('plus' | 'basic')` → `criador` (legado). `normalizePlanCode('')` → `free`.
- O admin pode editar preço, cota, contas, benefícios, destaque e recursos no painel; o banco é a
  fonte da verdade em tempo de execução. A API impõe:
  - no máximo **3 planos ativos** (`MAX_ACTIVE_PLANS = 3`) — criar ou reativar além disso retorna
    `400 PLAN_LIMIT_REACHED`;
  - **preço mensal > 0** e **cota mensal ≥ 1** (não existe plano gratuito/zerado);
  - código `free` reservado (não pode ser criado como plano comercial).
- Banco novo: cria os 3 planos. Migração de catálogo antigo: aplica a matriz v7 e garante os 3
  planos uma única vez; se o admin remover/desativar um plano depois, ele não é recriado no boot.

## 2. Recursos (`PlanResource`)

| Chave | Rótulo | Onde é exigido | Criador | Pro | Agência |
| --- | --- | --- | :-: | :-: | :-: |
| `automations` | Automações de comentário e DM | `/automations*`, `/activity` e `/dashboard/summary` (front) | ✅ | ✅ | ✅ |
| `socialAccounts` | Contas sociais conectadas | `/social-accounts*` | ✅ | ✅ | ✅ |
| `shortLinks` | Links curtos e rastreamento de cliques | `/links*` | ✅ | ✅ | ✅ |
| `analytics` | Relatórios e métricas avançadas | `/dashboard/analytics` | ❌ | ✅ | ✅ |
| `tiktokBeta` | TikTok (beta) | criação de conta `TIKTOK` | ❌ | ✅ | ✅ |
| `store` | Loja de serviços | `/catalog/products*`, criação/cancelamento de pedido | ✅ | ✅ | ✅ |
| `exportData` | Exportação completa de dados | `/export/all` e `canExport` | ❌ | ✅ | ✅ |

`requirePlanResource(resource, options?)`:

- `allowAdmin` padrão = `options.allowAdmin ?? resource !== 'exportData'`.
- Para admin, os recursos são todos `true`, **exceto** `exportData`, que espelha
  `planResources.exportData === true` do plano do admin.
- `canExport` é `access.resources.exportData === true` (inclusive para admin).
- Em recurso bloqueado: `403` com código `PLAN_RESOURCE_REQUIRED` e mensagem amigável.
- Sem plano (`free`): nenhum recurso liberado; o front mostra paywall/rota para `/planos`.

## 3. `PlanAccess` (`GET /plan/access`)

```ts
interface PlanAccess {
  plan: string                 // plano efetivo ('free' = sem plano/sem acesso)
  billingPlan: string          // plano salvo em tb_users.plan (pode ser pago mesmo vencido)
  planName: string | null      // nome do plano ou 'Sem plano'
  isPaid: boolean
  isAdmin: boolean
  expired: boolean             // era pago e está sem assinatura válida
  resources: PlanResources
  canExport: boolean
  source: 'default' | 'admin' | 'webhook' | 'unknown'
  subscriptionStatus: string | null
  currentPeriodEnd: string | null
  monthlyQuota: number
  monthlyActionsUsed: number
  monthlyActionsRemaining: number
  monthlyUsagePercent: number  // 0–100, 1 casa decimal
  quotaState: 'none' | 'ok' | 'warning' | 'critical' | 'exceeded'
  maxSocialAccounts: number
}
```

Resolução (`getPlanAccess(userId)`):

1. Carrega o usuário no banco; sem usuário → `free`, sem recursos, cota 0, contas 0.
2. Normaliza o plano salvo (`plus`/`basic` → `criador`; vazio → `free`).
3. Carrega `tb_plans` pelo código (exceto `free`, que não tem plano), assinatura mais recente e
   `tb_usagePeriods` do mês UTC corrente.
4. Recursos padrão: `tb_plans.resources` preenchido com `defaultResourcesForPlan` quando faltar
   campo. Cota/contas padrão: `defaultQuotaForPlan`/`defaultMaxAccountsForPlan`.
5. **Admin:** todos os recursos `true`, exceto `exportData` conforme o plano; `isPaid = true`,
   `isAdmin = true`; cota/contas do plano.
6. **Usuário comum com plano pago** (`billingPlan !== 'free'`):
   - assinatura mais recente válida (`active`, `trialing`, `past_due` dentro do período + tolerância
     de 24h; ou `canceled` com `cancelAtPeriodEnd` ainda dentro do período) **ou**
     `manualAccess === true` → mantém plano, recursos, cota e contas;
   - caso contrário → **paywall total**: `plan = 'free'`, `billingPlan` preservado,
     `expired = true`, recursos todos `false`, cota `0`, contas `0`.
7. **Usuário comum sem plano** (`billingPlan === 'free'`): mesmo paywall, com `expired = false`.

`monthlyUsagePercent` e `quotaState` são calculados por `quotaUsagePercentFor` e `quotaStateFor`:

- `none`: cota ≤ 0 (sem plano ou plano sem cota);
- `ok`: uso < 70%;
- `warning`: ≥ 70% e < 90%;
- `critical`: ≥ 90% e < 100%;
- `exceeded`: ≥ 100% (cota esgotada).

O front exibe banner de aviso no shell e na página de planos (`quotaState` + `monthlyUsagePercent`),
além do card de cota do Dashboard.

## 4. Cota mensal de execuções

**1 execução = 1 comentário processado** (resposta pública e/ou DM). Não é por mensagem enviada
nem por contato único; o modelo é uma adaptação do controle da ferramenta mais conhecida do
mercado, mas **sem cobrança de excedente** (teto rígido).

Coleção `tb_usagePeriods` (`userId`, `periodKey = YYYY-MM`, `quota`, `actionsUsed`,
`periodStart`, `periodEnd`, índice único `(userId, periodKey)`).

`consumeMonthlyAction(userId, quota)`:

1. Faz upsert do período do mês corrente: `$set` atualiza `quota`, `periodStart` e `periodEnd`
   (se o plano mudar no meio do mês — upgrade/downgrade/expiração — a cota vigente passa a valer
   imediatamente) e `$setOnInsert` cria `actionsUsed: 0`. Corrida de upsert (`11000`) é ignorada
   pelo índice único.
2. Executa `findOneAndUpdate({ userId, periodKey, $expr: { $lt: ['$actionsUsed', '$quota'] } }, { $inc: { actionsUsed: 1 } })`,
   ou seja, só incrementa enquanto `actionsUsed < quota` do documento.
3. Retorna `true` quando reservou a execução; `false` quando a cota acabou (ou `quota <= 0`).
4. `refundMonthlyAction(userId)` faz `$inc: { actionsUsed: -1 }` condicionado a `actionsUsed > 0`
   e é usado pelo worker quando uma tentativa falha sem enviar nada (o retry cobra novamente;
   cada interação paga no máximo uma execução).

O consumo acontece no worker **antes** de chamar a Graph API, somente quando há regra casada e
não há bloqueio de cooldown. Interações que não geram envio (sem regra/cooldown) não debitam cota.
Quando a cota acaba, a interação é registrada como `SKIPPED_QUOTA` em `tb_interactionLogs` e
aparece no resumo do dashboard (`interactions.skippedMonth`). Não há cobrança de excedente:
novas execuções ficam pausadas até o próximo ciclo ou upgrade.

O dashboard (`GET /dashboard/summary`) retorna `quota: { periodKey, monthlyQuota, used, remaining,
percent }`; o percentual é o mesmo `used / quota` (teto em 100).

## 5. Limite de contas sociais

`maxSocialAccounts` vem do plano efetivo (fallback por código; `0` para sem plano). Na criação de
conta social (manual e OAuth), usuários não-admin têm o total existente comparado com
`access.maxSocialAccounts`; acima do limite → `403 ACCOUNT_LIMIT_REACHED` (com lock por usuário
para evitar corrida). O front mostra o contador no card de contas e esconde/desabilita o botão
quando o limite é atingido; contas já conectadas ainda podem ser reconectadas pelo OAuth.

## 6. Expiração e revogação de assinaturas

`expireOverdueSubscriptions()` (`subscriptionExpirationService.ts`):

- percorre usuários não-admin com plano pago e `manualAccess=false` cuja assinatura mais recente
  está vencida além da tolerância de 24h (ou inexistente);
- rebaixa `plan` para `free` (sem plano / sem acesso), registra `planSource` e atualiza assinaturas
  vencidas para `unpaid`;
- roda no boot e a cada 24h em servidor fixo; em serverless, `POST /plan/expire-cron`
  (segredo) ou `POST /plan/expire` (admin) disparam manualmente.

O webhook Cakto aplica a mesma regra em estorno/chargeback: assinatura cancelada e `plan = 'free'`
(sem acesso), preservando `manualAccess` e admin. Detalhes em `INTEGRACAO_CAKTO.md`.

## 7. Exportação e LGPD

- `GET /export/all`: exige `exportData` no plano efetivo (Pro/Agência), sem bypass de admin.
- `GET /users/me/data`: cópia JSON dos dados do titular, disponível a qualquer autenticado
  (direito LGPD), independente do recurso de exportação.
- Formatos de exportação são gerados no front (`FRONT/src/lib/exportBundle.ts`): PDF, CSV e XLSX.
- `GET /activity` e a rota `/atividade` exigem o recurso `automations` (bloqueados sem plano).
