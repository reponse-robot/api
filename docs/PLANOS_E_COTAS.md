# Planos, recursos e cotas — Comentou (API)

Regras de negócio vivem em `src/constants/planAccess.ts` e `src/modules/plans/planAccessService.ts`.
O detalhamento administrativo está em `ADMINISTRACAO.md`.

## 1. Catálogo de planos (matriz v5)

| Plano | Código | Preço ref. | DMs/mês | Contas | Recursos |
| --- | --- | --- | --- | --- | --- |
| Free | `free` | R$ 0 | 250 | 1 | automations, socialAccounts, shortLinks, store |
| Criador | `criador` | R$ 49 | 5.000 | 1 | + analytics, exportData |
| Pro | `pro` | R$ 99 | 25.000 | 3 | + tiktokBeta |
| Agência | `agencia` | R$ 199 | 100.000 | 5 | todos |

- `PLAN_MATRIX_VERSION = 5`. Ao subir esse número, o seed/migração (`catalogSeed.ts`) reaplica
  preço, cota, contas, recursos e benefícios padrão nos planos do catálogo.
- O admin pode editar preço, cota, contas, benefícios e recursos no painel; o banco é a fonte
  da verdade em tempo de execução.
- Planos legados `plus` e `basic` são normalizados para `criador` em qualquer leitura
  (`normalizePlanCode`) e migrados no boot. `legacyPlanCodes('criador')` lista os três códigos
  para consultas de compatibilidade.

## 2. Recursos (`PlanResource`)

| Chave | Rótulo | Onde é exigido |
| --- | --- | --- |
| `automations` | Automações de comentário e DM | `/automations*` |
| `socialAccounts` | Contas sociais conectadas | `/social-accounts*` |
| `shortLinks` | Links curtos e rastreamento de cliques | `/links*` |
| `analytics` | Relatórios e métricas | `/dashboard/analytics` |
| `tiktokBeta` | TikTok (beta) | criação de conta `TIKTOK` |
| `store` | Loja de serviços | `/catalog/products*`, criação/cancelamento de pedido |
| `exportData` | Exportação de dados | `/export/all` e `canExport` |

`requirePlanResource(resource, options?)`:

- `allowAdmin` padrão = `options.allowAdmin ?? resource !== 'exportData'`.
- Para admin, os recursos são todos `true`, **exceto** `exportData`, que espelha
  `planResources.exportData === true`.
- `canExport` é `access.resources.exportData === true` (inclusive para admin).
- Em recurso bloqueado: `403` com código `PLAN_RESOURCE_REQUIRED` e mensagem amigável.

## 3. `PlanAccess` (`GET /plan/access`)

```ts
interface PlanAccess {
  plan: string                 // plano efetivo (vira 'free' se assinatura paga venceu)
  billingPlan: string          // plano salvo em tb_users.plan
  planName: string | null
  isPaid: boolean
  isAdmin: boolean
  expired: boolean             // assinatura paga vencida/ausente
  resources: PlanResources
  canExport: boolean
  source: 'default' | 'admin' | 'webhook' | 'unknown'
  subscriptionStatus: string | null
  currentPeriodEnd: string | null
  monthlyQuota: number
  monthlyActionsUsed: number
  monthlyActionsRemaining: number
  maxSocialAccounts: number
}
```

Resolução:

1. Normaliza o plano salvo (`plus`/`basic` → `criador`).
2. Carrega `tb_plans` pelo código já normalizado (`plus`/`basic` viram `criador`; a migração
   do catálogo também converte os documentos) e preenche recursos ausentes com
   `defaultResourcesForPlan`, cota com `defaultQuotaForPlan` e contas com
   `defaultMaxAccountsForPlan` quando o plano não tem o campo.
3. Admin: todos os recursos `true`, exceto `exportData` conforme o plano; `isPaid` efetivo.
4. Usuário comum com plano pago: verifica a assinatura mais recente (`tb_subscriptions`).
   - válida (`active`, `trialing`, `past_due` dentro do período + tolerância de 24h) ou
     `manualAccess=true` → mantém o plano e seus recursos;
   - vencida/ausente → `plan = 'free'`, `expired = true`, recursos do Free.
5. Cota e limite de contas vêm do plano efetivo (`tb_plans.monthlyQuota` /
   `maxSocialAccounts`, com defaults por código).

## 4. Cota mensal de DMs

Coleção `tb_usagePeriods` (`userId`, `periodKey = YYYY-MM`, `quota`, `actionsUsed`,
`periodStart`, `periodEnd`, índice único `(userId, periodKey)`).

`consumeMonthlyAction(userId, quota)`:

1. Faz upsert do período do mês corrente: `$set` atualiza `quota`, `periodStart` e `periodEnd`
   (se o plano mudar no meio do mês — upgrade/downgrade/expiração — a cota vigente passa a
   valer imediatamente) e `$setOnInsert` cria `actionsUsed: 0`. Corrida de upsert (`11000`) é
   ignorada pelo índice único.
2. Executa `findOneAndUpdate({ userId, periodKey, $expr: { $lt: ['$actionsUsed', '$quota'] } }, { $inc: { actionsUsed: 1 } })`,
   ou seja, só incrementa enquanto `actionsUsed < quota` do documento.
3. Retorna `true` quando reservou a ação; `false` quando a cota acabou (ou `quota <= 0`).
4. `refundMonthlyAction(userId)` faz `$inc: { actionsUsed: -1 }` condicionado a
   `actionsUsed > 0` e é usado pelo worker quando uma tentativa falha sem enviar nada (o retry
   cobra novamente, então cada interação paga no máximo uma ação).

O consumo acontece no worker **antes** de chamar a Graph API, somente quando há regra casada e
não há bloqueio de cooldown. Interações que não geram envio não debitam cota. Quando a cota
acaba, a interação é registrada como `SKIPPED_QUOTA` em `tb_interactionLogs` e aparece no
resumo do dashboard (`interactions.skippedMonth`).

`getPlanAccess` expõe `monthlyActionsRemaining = max(0, quota - actionsUsed)`. O dashboard
(`GET /dashboard/summary`) retorna também `quota.percent` (0–100).

## 5. Limite de contas sociais

Na criação de conta social, usuários não-admin têm o total existente comparado com
`access.maxSocialAccounts`. Acima do limite → `403` com mensagem indicando o limite do plano.
O front mostra o limite no formulário de contas.

## 6. Expiração de assinaturas

`expireOverdueSubscriptions()` (`subscriptionExpirationService.ts`):

- percorre usuários não-admin com plano pago e `manualAccess=false` cuja assinatura mais recente
  está vencida além da tolerância de 24h (ou inexistente);
- rebaixa `plan` para `free`, registra `planSource` e atualiza assinaturas vencidas para `unpaid`;
- roda no boot e a cada 24h em servidor fixo; em serverless, `POST /plan/expire-cron`
  (segredo) ou `POST /plan/expire` (admin) disparam manualmente.

## 7. Exportação e LGPD

- `GET /export/all`: exige `exportData` no plano efetivo, sem bypass de admin.
- `GET /users/me/data`: cópia JSON dos dados do titular, disponível a qualquer autenticado
  (direito LGPD), independente do recurso de exportação.
- Formatos de exportação são gerados no front (`FRONT/src/lib/exportBundle.ts`): PDF, CSV e XLSX.
