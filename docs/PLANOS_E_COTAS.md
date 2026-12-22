# Planos, recursos e cotas — DMGo (API)

Regras de negócio vivem em `src/constants/planAccess.ts` e `src/modules/plans/planAccessService.ts`.
O detalhamento administrativo está em `ADMINISTRACAO.md`; a análise de mercado que fundamentou as
escolhas está em `../../docs/ANALISE_COMPETIDORES_E_PLANOS.md`.

## 1. Catálogo de planos (matriz v9 — preços de validação)

O DMGo tem **exatamente 3 planos comerciais, todos pagos** — não existe plano gratuito.
Os valores abaixo são preços de validação do produto (features de roadmap com custo/App Review
não foram incluídas na proposta comercial).

| Plano | Código | Preço ref. | Execuções/mês | Contas | Recursos extras |
| --- | --- | ---: | ---: | ---: | --- |
| Criador | `criador` | R$ 29,90 | 3.000 | 1 | automações, contas, links curtos, loja |
| Pro (destaque) | `pro` | R$ 69,90 | 15.000 | 3 | + `analytics`, `exportData`, `broadcasts` |
| Agência | `agencia` | R$ 149,90 | 100.000 | 5 | tudo do Pro |

- `PLAN_MATRIX_VERSION = 9`. Ao subir esse número, o seed/migração (`catalogSeed.ts`) reaplica preço,
  cota, contas, recursos, benefícios, destaque e tagline padrão nos 3 planos existentes.
- **Gift (Pro) não é plano de catálogo**: é o pseudo-plano `plan: 'gift'` aceito somente nas rotas
  admin, que grava `tb_users.plan = 'pro'` + `tb_users.manualAccess = true` e força `type = 'user'`
  (Gift nunca tem acesso administrativo; não pode ser aplicado ao próprio admin). Equivale ao Pro
  (15.000 execuções, 3 contas, `analytics`, `exportData`, `broadcasts`), não aparece na vitrine nem
  em `GET /catalog/plans`, não conta no limite de 3 planos, não expira, não é revogado por
  estorno/chargeback e é exposto em `GET /plan/access` como `isGift: true`. Ver §3.1.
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
- Banco novo: cria os 3 planos. Migração de catálogo antigo: aplica a matriz v9 e garante os 3
  planos uma única vez; se o admin remover/desativar um plano depois, ele não é recriado no boot.

## 2. Recursos (`PlanResource`)

| Chave | Rótulo | Onde é exigido | Criador | Pro | Agência |
| --- | --- | --- | :-: | :-: | :-: |
| `automations` | Automações de comentário e DM | `/automations*`, `/activity` e `/dashboard/summary` (front) | ✅ | ✅ | ✅ |
| `socialAccounts` | Contas sociais conectadas | `/social-accounts*` | ✅ | ✅ | ✅ |
| `shortLinks` | Links curtos e rastreamento de cliques | `/links*` | ✅ | ✅ | ✅ |
| `analytics` | Relatórios e métricas avançadas | `/dashboard/analytics` | ❌ | ✅ | ✅ |
| `tiktokBeta` | TikTok (beta) | roadmap; criação de conta `TIKTOK` (bloqueada na UI/controller) | ❌ | ❌ | ❌ |
| `store` | Loja de serviços | `/catalog/products*`, criação/cancelamento de pedido | ✅ | ✅ | ✅ |
| `broadcasts` | Disparos em lote para contatos | `/broadcasts*` e página `/disparos` (Pro/Agência) | ❌ | ✅ | ✅ |
| `exportData` | Exportação completa de dados | `/export/all` e `canExport` | ❌ | ✅ | ✅ |

`requirePlanResource(resource, options?)`:

- `allowAdmin` padrão = `options.allowAdmin ?? true` — **admin passa em todos os recursos,
  inclusive `exportData`**, como no projeto GERENCIADOR FINANCEIRO.
- Para admin, `resources` são todos `true` e `canExport` é `true`; não depende do plano do admin.
- Para usuário comum, `canExport` é `access.resources.exportData === true` (Pro/Agência).
- Em recurso bloqueado: `403` com código `PLAN_RESOURCE_REQUIRED` e mensagem amigável.
- Sem plano (`free`): nenhum recurso liberado; o front mostra paywall/rota para `/planos`.

`requireActivePlan()` (middleware adicional para rotas que qualquer plano pago pode usar, mas que
não devem ficar abertas no paywall — ex.: `GET /dashboard/summary`):

- admin passa sempre;
- usuário comum precisa de `hasActivePlanAccess(access)` (plano pago ativo ou Gift);
- caso contrário `403 PLAN_REQUIRED`; rotas de recurso específico continuam usando
  `requirePlanResource(resource)` (o `requireActivePlan` não substitui o gate de recurso).

## 3. `PlanAccess` (`GET /plan/access`)

```ts
interface PlanAccess {
  plan: string                 // plano efetivo ('free' = sem plano/sem acesso)
  billingPlan: string          // plano salvo em tb_users.plan (pode ser pago mesmo vencido)
  planName: string | null      // nome do plano ou 'Sem plano'
  isPaid: boolean
  isAdmin: boolean
  isGift: boolean              // plano pago concedido como cortesia (manualAccess=true)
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
5. **Admin:** `resources` todos `true` (inclui `exportData`), `canExport = true`, `isAdmin = true`,
   `isGift = false`; não depende de plano/assinatura. `plan` efetivo é o `billingPlan` (ou `admin`
   se o plano for o sentinela `free`); cota de referência = cota do plano (ou 15.000 do Pro se
   zero/ausente) e `maxSocialAccounts` do plano (ou 3). O worker **não consome cota para admin**
   e os controllers de conta tratam admin sem limite prático.
6. **Usuário comum com plano pago** (`billingPlan !== 'free'`):
   - assinatura mais recente válida (`active`, `trialing`, `past_due` dentro do período + tolerância
     de 24h; ou `canceled` com `cancelAtPeriodEnd` ainda dentro do período) **ou**
     `manualAccess === true` (Gift) → mantém plano, recursos, cota e contas; `isGift = manualAccess`;
   - caso contrário → **paywall total**: `plan = 'free'`, `billingPlan` preservado,
     `expired = true`, `isGift = false`, recursos todos `false`, cota `0`, contas `0`.
7. **Usuário comum sem plano** (`billingPlan === 'free'`): mesmo paywall, com `expired = false` e
   `isGift = false`.

### 3.1 Gift (Pro) (cortesia) — `manualAccess`

- No painel admin o plano **Gift (Pro)** (`plan: 'gift'`, ou `gift: true` nas rotas
  `POST /users`, `PUT /users/:userId`, `PATCH /users/:userId/plan`) grava `plan = 'pro'` +
  `manualAccess = true` + `planSource = 'admin'`; confere o mesmo acesso, cota e limites do Pro
  (15.000 execuções, 3 contas, `analytics`, `exportData`, `broadcasts`), mas nunca tem acesso
  administrativo (`type` é forçado para `user`). Apenas administradores podem conceder/remover.
- Criar usuário com plano pago sem informar `gift` mantém o padrão `gift: true` (Gift/cortesia);
  `gift: false` explícito cria/define um plano comum, que exige assinatura paga ou liberação
  manual para acessar. Trocar o tier de um assinante pagante sem `gift: true` não o transforma em
  Gift; ao atribuir um plano pago a quem estava sem plano, concede como Gift.
- `gift: false` / plano comum remove a cortesia (o usuário volta ao paywall se não houver
  assinatura válida). Auto-rebaixamento do próprio admin via Gift é bloqueado (400).
- Não expira (`expireOverdueSubscriptions` ignora `manualAccess`), não é revogado por
  estorno/chargeback da Cakto (webhook preserva `manualAccess`), e quando o usuário compra um
  plano pago pelo checkout da Cakto o webhook ativa a assinatura e zera `manualAccess` (vira
  assinatura paga normal).
- O usuário Gift consome cota normal do Pro e vê o selo “Gift (cortesia)” no front; o pseudo-plano
  Gift não aparece na vitrine nem no catálogo comercial.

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

O worker **não consome cota para admin** (`access.isAdmin` ignora o débito); usuários comuns
(inclusive Gift) consomem normalmente a cota do plano. **Disparos em lote** também debitam 1
execução por DM enviada (e estornam em falha de envio); cota esgotada pausa a campanha. Detalhes
em `DISPAROS_EM_LOTE.md`.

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
- roda no boot e a cada 24h no processo contínuo da VPS; `POST /plan/expire-cron` (segredo) ou
  `POST /plan/expire` (admin) também permitem disparo manual.

O webhook Cakto aplica a mesma regra em estorno/chargeback: assinatura cancelada e `plan = 'free'`
(sem acesso), preservando `manualAccess` e admin. Detalhes em `INTEGRACAO_CAKTO.md`.

## 7. Exportação e LGPD

- `GET /export/all`: exige `exportData` no plano efetivo (Pro/Agência) para usuários comuns;
  **admin tem acesso total** (`canExport = true`, bypass no `requirePlanResource`).
- `GET /users/me/data`: cópia JSON dos dados do titular, disponível a qualquer autenticado
  (direito LGPD), independente do recurso de exportação.
- Formatos de exportação são gerados no front (`FRONT/src/lib/exportBundle.ts`): PDF, CSV e XLSX.
- `GET /activity` e a rota `/atividade` exigem o recurso `automations` (bloqueados sem plano).
- `GET /dashboard/summary` exige `requireActivePlan()` (plano ativo, Gift ou admin);
  `GET /dashboard/analytics` exige o recurso `analytics` (Pro/Agência; admin passa).
- `GET /orders` continua autenticado (necessário para a página de planos/loja mostrar compras);
  criação/cancelamento de pedido exige `store` (todos os planos pagos têm).
