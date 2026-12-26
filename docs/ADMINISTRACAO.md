# Administração, planos, cotas e controle de acesso — DMGo (API)

Documento de arquitetura do ambiente administrativo, do catálogo de planos, dos recursos
liberados por plano, da cota mensal de execuções e do controle de usuários. Vale para a API
(`API/`) e para o front (`FRONT/`). A visão de interface está em `FRONT/docs/ADMINISTRACAO.md`.

## 1. Princípios

- **O plano é a fonte da verdade.** O acesso é resolvido no banco (`tb_users.plan` +
  `tb_plans.resources` + `tb_plans.monthlyQuota` + `tb_plans.maxSocialAccounts`), nunca a
  partir de dados do JWT ou do `localStorage`.
- **Defesa em duas camadas.** O front esconde/desabilita e mostra a tela de upgrade; a API
  revalida o recurso em cada rota protegida. Chamar a API direto não contorna o plano.
- **Admin tem todos os recursos.** Rotas de gestão usam os mesmos middlewares, mas
  administradores passam em todas as verificações de recurso, **incluindo `exportData`**
  (`canExport = true`), como no GERENCIADOR FINANCEIRO. Implementação em
  `planAccessService.ts`: `allowAdmin = options.allowAdmin ?? true`, admin recebe
  `resources` todos `true` e `canExport: true`. O worker não consome cota para admin.
- **Gift (cortesia).** O admin concede um dos 3 planos pagos (Criador, Pro ou Agência) como Gift
  (`tb_users.manualAccess = true`, `accessExpiresAt` = validade em dias, padrão 90); é exposto
  como `isGift`/`expiresAt` em `GET /plan/access`. No painel admin o pseudo-plano `gift` aceita
  `giftPlan` (plano espelhado) e `giftDays` (dias), **nunca tem acesso administrativo**
  (`type = 'user'`), só pode ser definido por admin e não existe em `tb_plans`/catálogo/vitrine.
  Ao vencer, bloqueia todos os recursos, desliga as automações e envia aviso por e-mail; pagar
  reativa o plano, mas as automações precisam ser religadas manualmente.
- **Cota mensal é consumo atômico.** A cota de execuções por mês fica em `tb_usagePeriods`
  e é consumida com incremento condicionado (`actionsUsed < quota`), sem depender de leitura
  prévia. A cota só é debitada quando a automação realmente vai enviar resposta/DM.
- **Cálculos e arquivos no navegador.** PDF/CSV/Excel são gerados no cliente. A API só
  entrega dados brutos e verifica se o usuário pode exportar.

## 2. Modelo de dados

### 2.1 `tb_users`

| Campo | Tipo | Observação |
| --- | --- | --- |
| `id` | string (uuid) | id interno |
| `name` | string | nome |
| `email` | string | único, minúsculo |
| `passwordHash` | string | bcrypt |
| `type` | `user` \| `admin` | admin não paga plano e tem todos os recursos (incluindo exportação); `role` antigo é migrado para cá |
| `status` | `active` \| `inactive` \| `blocked` | `active` = conta ativada; `inactive` = cadastro aguardando confirmação de e-mail; `blocked` = **desativado** pelo admin (não loga e o token antigo é recusado) |
| `emailVerified` | boolean | `false` até clicar no link de confirmação |
| `emailVerificationTokenHash` | string \| null | hash SHA-256 do código (nunca o código puro) |
| `emailVerificationExpires` | Date \| null | validade de 30 minutos; limpo na ativação/expiração |
| `plan` | string | código do plano (`criador`, `pro`, `agencia` ou customizado); `free` = sentinela de "sem plano/sem acesso" |
| `manualAccess` | boolean | **Gift (cortesia)** ativo: plano liberado manualmente pelo admin; zerado pela rotina ao vencer |
| `accessExpiresAt` | Date \| null | validade do Gift (dias informados em `giftDays`; `null` = cortesia sem expiração) |
| `accessExpiredAt` | Date \| null | marcado quando o plano/Gift venceu ou foi revogado (alimenta o modal de renovação) |
| `planExpiryNotifiedFor` | Date \| null | vencimento já avisado por e-mail (idempotência da rotina diária) |
| `planSource` | `default` \| `admin` \| `webhook` | origem da última mudança |
| `planUpdatedAt` | Date \| null | auditoria simples |
| `failedLoginAttempts` / `lockedUntil` | number / Date \| null | proteção de força bruta |
| `weeklyEmailEnabled` | boolean | opt-in do resumo semanal |
| `resetTokenHash`, `resetTokenExpires` | — | recuperação de senha |
| `createdAt`, `updatedAt` | Date | auditoria |

`plus` e `basic` são nomes legados do plano **Criador**. A migração converte usuários e planos
para `criador`; `normalizePlanCode()` também trata os dois nomes em qualquer leitura, e
`legacyPlanCodes('criador')` devolve `['criador', 'basic', 'plus']` para consultas.

### 2.2 `tb_plans`

| Campo | Tipo | Observação |
| --- | --- | --- |
| `id` | string (uuid) | |
| `code` | string | slug único; é o valor salvo em `user.plan`; não muda após criado |
| `name` | string | rótulo exibido |
| `tagline` | string | descrição curta |
| `priceMonthly` | number | preço mensal em reais; planos comerciais exigem > 0 (não existe plano gratuito) |
| `monthlyQuota` | number | cota mensal de execuções (1 execução = 1 comentário processado; default por plano) |
| `maxSocialAccounts` | number | máximo de contas sociais conectadas (default por plano) |
| `features` | string[] | benefícios exibidos na tela de planos |
| `resources` | objeto de booleanos | catálogo abaixo, preenchido por `fillPlanResources` |
| `highlight` | boolean | “Recomendado” |
| `position` | number | ordenação |
| `active` | boolean | plano vendido/exibido; inativo continua valendo para quem já está nele |

### 2.3 Catálogo de recursos (`PLAN_RESOURCE_LABELS`)

| Chave | Rótulo | Sem plano (`free`) | Criador | Pro | Agência |
| --- | --- | --- | --- | --- | --- |
| `automations` | Automações de comentário e DM | ❌ | ✅ | ✅ | ✅ |
| `socialAccounts` | Contas sociais conectadas | ❌ | ✅ | ✅ | ✅ |
| `shortLinks` | Links curtos e rastreamento de cliques | ❌ | ✅ | ✅ | ✅ |
| `analytics` | Relatórios e métricas avançadas | ❌ | ❌ | ✅ | ✅ |
| `tiktokBeta` | TikTok (beta / roadmap, não anunciado) | ❌ | ❌ | ❌ | ❌ |
| `store` | Loja de serviços | ❌ | ✅ | ✅ | ✅ |
| `broadcasts` | Disparos em lote para contatos | ❌ | ❌ | ✅ | ✅ |
| `exportData` | Exportação completa de dados | ❌ | ❌ | ✅ | ✅ |

Os padrões são apenas o ponto de partida: o admin pode ligar/desligar qualquer recurso em
qualquer plano. Planos novos herdam os padrões do código; o admin ajusta no painel. A matriz
tem versão `PLAN_MATRIX_VERSION = 9`; subir o número força a migração dos 3 planos no boot.
O antigo plano `free` foi removido do catálogo comercial; `free` é somente o sentinela interno
de "sem plano" (todos os recursos `false`, cota 0, contas 0).

### 2.4 Cotas e preços padrão (`DEFAULT_PLAN_*`)

| Plano | Preço de referência | Execuções/mês | Contas sociais |
| --- | --- | --- | --- |
| `free` (sem plano, sem documento em `tb_plans`) | R$ 0 | 0 | 0 |
| `criador` | R$ 29,90 | 3.000 | 1 |
| `pro` (destaque) | R$ 69,90 | 15.000 | 3 |
| `agencia` | R$ 149,90 | 100.000 | 5 |

O admin pode alterar preço/cota/contas/recursos, mas a API impõe no máximo **3 planos ativos**,
**preço > 0** e **cota >= 1**. O código `free` é reservado e não pode ser criado como plano.

### 2.5 `tb_usagePeriods`

| Campo | Observação |
| --- | --- |
| `userId`, `periodKey` | índice único `(userId, periodKey)`; `periodKey` = `YYYY-MM` |
| `quota` | cota vigente no período |
| `actionsUsed` | ações de resposta/DM consumidas |
| `periodStart` / `periodEnd` | janela mensal |

`consumeMonthlyAction(userId, quota)` faz upsert do período corrente e `findOneAndUpdate`
condicionado a `actionsUsed < quota` com `$inc: { actionsUsed: 1 }`. Se o período ainda não
existe, cria com a cota recebida. Retorna `false` quando a cota acabou (o worker registra
`SKIPPED_QUOTA`). `getPlanAccess()` expõe `monthlyQuota`, `monthlyActionsUsed`,
`monthlyActionsRemaining`, `monthlyUsagePercent`, `quotaState` (`none`/`ok`/`warning`/`critical`/`exceeded`)
e `maxSocialAccounts`. Alertas em 70%/90%/100% (estilo ManyChat), mas sem cobrança de excedente:
ao atingir 100% as novas execuções ficam pausadas até o próximo ciclo ou upgrade.

### 2.6 `tb_subscriptions`

| Campo | Observação |
| --- | --- |
| `userId` | dono da assinatura |
| `provider` | `perfectpay`, `cakto`, `stripe`, `test`… |
| `externalSubscriptionId` | id no provedor; índice único parcial |
| `planType` | código do plano (`criador`, `pro`, `agencia`, custom) |
| `status` | `active`, `trialing`, `canceled`, `past_due`, `unpaid`, `incomplete` |
| `currentPeriodStart` / `currentPeriodEnd` | período pago |
| `cancelAtPeriodEnd` | cancelou, mas mantém até o fim |
| `lastEventAt` | recência do último evento aplicado |

`getPlanAccess()` considera a assinatura mais recente. Assinatura ativa/trial/past_due com
período válido (tolerância de 24h) libera os recursos. Cancelada com `cancelAtPeriodEnd` libera
até o fim do período. Vencida (ou Gift com `accessExpiresAt <= agora`) corta todos os recursos,
inclusive com Gift ativo vencido; conta bloqueada/pendente também fica sem acesso.

### 2.7 `tb_caktoEvents` e `tb_caktoMappings`

**`tb_caktoEvents`** — log/idempotência do webhook Cakto:

| Campo | Observação |
| --- | --- |
| `caktoEventId` | uuid público do evento |
| `providerEventKey` | chave idempotente derivada (única) — `event:orderId`, `event:orderId:current_period` ou hash da allowlist |
| `event`, `orderId`, `orderStatus`, `email`, `productId`, `productName`, `offerId`, `amount` | campos extraídos do pedido para lista/busca |
| `planCode` | plano resolvido pelo mapeamento local (ou null) |
| `status` | `RECEIVED`, `PROCESSED`, `FAILED`, `IGNORED` |
| `attempts`, `lastError` | tentativas e motivo/erro (`unmapped-product`, `stale-event`, ...) |
| `payload` | allowlist sanitizada (sem segredo/documento/telefone/endereço/cartão) |
| `processingAt`, `receivedAt`, `processedAt` | claim atômico (lease 60s) e datas |

`tb_caktoEvents` guarda apenas a allowlist sanitizada, nunca o corpo cru.

**`tb_caktoMappings`** — catálogo local `produto/oferta Cakto → plano`:

| Campo | Observação |
| --- | --- |
| `id` | uuid |
| `externalId` | `product.id` ou `offer.id` da Cakto |
| `kind` | `product` \| `offer` (default `product`) |
| `planCode` | `criador`, `pro` ou `agencia` (validado em `tb_plans` ativo e não-`free`) |
| `label` | rótulo opcional |
| `active` | bool (default `true`) |

Índice único `(kind, externalId)`. Resolução: `offer` tem prioridade sobre `product`; sem
mapeamento ativo → `FAILED (unmapped-product)`. Detalhes em [`INTEGRACAO_CAKTO.md`](INTEGRACAO_CAKTO.md).

### 2.8 Demais coleções do domínio

| Coleção | Papel |
| --- | --- |
| `tb_socialAccounts` | contas Instagram/Facebook conectadas (via OAuth ou conexão manual); token `accessTokenEnc`/`refreshTokenEnc` criptografado em AES-256-GCM, `healthStatus` (`connected`, `needs_reconnect`, `error`), `lastWebhookAt`; `metadata.instagramBusinessId`/`pageId`/`source: 'oauth'` |
| `tb_oauthSessions` | sessão temporária do OAuth da Meta (uso único, TTL `META_OAUTH_SESSION_TTL_MS` via índice em `expiresAt`): `userId`, `provider: 'meta'`, `candidates[]` com tokens **criptografados** (`accessTokenEnc`), `expiresAt`. Nunca devolve tokens; detalhes em `META_OAUTH.md` |
| `tb_automationRules` | regras por conta social: `triggerType` (`COMMENT_ANY`, `COMMENT_KEYWORD`), `keywords[]`, `actionChannel` (`PUBLIC_REPLY`, `DIRECT_MESSAGE`, `BOTH`), `publicTemplates[]`, `dmTemplates[]` (spintax), `shortLinkId`, `cooldownMinutes`, `postExternalId`, `isActive` |
| `tb_shortLinks` | links rastreáveis por usuário (`slug`, `targetUrl`, `title`, `totalClicks`, `lastClickAt`) |
| `tb_linkClicks` | cliques com `ipHash` (nunca IP puro), `userAgent`, `referer` |
| `tb_interactionLogs` | histórico de processamento: `status` (`SENT`, `FAILED`, `SKIPPED_COOLDOWN`, `SKIPPED_QUOTA`), `replySent`, `dmSent`, `error`, `rawContext` |
| `tb_webhookQueue` | fila FIFO de eventos de comentário da Meta (detalhes em `WEBHOOKS_E_FILA_FIFO.md`) |
| `tb_products` / `tb_orders` | catálogo da loja de serviços e pedidos |
| `tb_notifications` | controle de envio/idempotência do resumo semanal |

## 3. Fluxo de acesso

### API

1. `authMiddleware` valida o JWT, busca o usuário no banco e recusa:
   - token inválido/expirado → 401;
   - usuário inexistente → 401;
   - `status = blocked` → 403 “Conta bloqueada”;
   - `emailVerified = false` → 403 “Confirme seu e-mail”;
   - `status = inactive` → 403 “Conta inativa”.
   O `type` usado nas permissões vem do banco, não do token.
2. `getPlanAccess(userId)` resolve:
   - plano normalizado (`plus`/`basic` → `criador`);
   - `resources` do plano, preenchendo chaves ausentes com os padrões (`fillPlanResources`);
   - assinatura mais recente e validade;
   - `isGift` (Gift ativo ou vencido), `expired`, `expiresAt`, `monthlyQuota`,
     `monthlyActionsUsed`, `monthlyActionsRemaining`, `monthlyUsagePercent`, `quotaState`,
     `maxSocialAccounts`.
3. `requirePlanResource(resource, options?)` bloqueia com 403 quando o recurso está `false`.
   - `allowAdmin` é `true` por padrão para TODOS os recursos, inclusive `exportData`; admin
     recebe `canExport = true`. Usuários comuns precisam do recurso no plano efetivo.
4. Rotas protegidas:

   | Rota | Recurso |
   | --- | --- |
   | `/automations*` | `automations` |
   | `/social-accounts*` (exceto `GET /social-accounts/oauth/callback`, público por causa do redirect da Meta) | `socialAccounts` |
   | `/links*` | `shortLinks` |
   | `/dashboard/analytics` | `analytics` |
   | `/catalog/products*` | `store` |
   | `POST /orders`, `PATCH /orders/:id/cancel` | `store` |
   | `/activity` | `automations` |
   | `/dashboard/summary` | `requireActivePlan()` (qualquer plano ativo, Gift ou admin) |
   | `/broadcasts*` (exceto `POST /broadcasts/cron`, público com segredo de cron) | `broadcasts` (Pro/Agência; admin passa) |
   | `/export/all` | `exportData` (admin passa por `allowAdmin`; usuários comuns precisam do recurso) |

   Rotas informativas ou de gestão não passam por recurso: `/plan/access`, `/plan/resources`,
   `/queue/*` (admin), `/users` (admin), `/orders/admin/all` (admin), `/users/me/*` (conta/LGPD).
   `GET /orders` continua autenticado para a página de planos/loja mostrar compras.

### Front

- `usePlanAccess()` busca `GET /plan/access` (cache de 60s).
- `AppShell` mostra um cadeado nos itens de menu com recurso bloqueado e o card de cota
  mensal (`monthlyActionsUsed` / `monthlyQuota`).
- `RequirePlanResource` envolve as rotas e mostra `PlanUpgradeGate` quando o recurso é `false`.
  Enquanto o acesso carrega, não bloqueia (evita piscar); a API continua validando.
- `Admin` usa `GET /plan/resources` para montar os switches de recursos do plano.

### Admin e vencimento de planos

- **Admin** (`type = admin`): `getPlanAccess()` devolve todos os recursos (incluindo
  `exportData`), `canExport = true`, `isAdmin = true`, `isGift = false`; o worker não consome
  cota para admin. O webhook não altera o plano do admin; a rotina diária ignora admin.
- **Usuário comum com plano pago**:
  - assinatura válida **ou** Gift ativo (`manualAccess = true` e `accessExpiresAt` ausente/futuro)
    → recursos, cota e contas do plano; `isGift` indica Gift ativo, `expired = false` e `expiresAt`
    traz o vencimento do Gift/assinatura; `isAdmin = false`;
  - Gift vencido (`accessExpiresAt <= agora`) ou assinatura vencida/ausente → **paywall total**:
    `plan = free`, `expired = true`, `isGift = true` (só Gift vencido), `expiresAt` preenchido,
    recursos todos `false`, cota 0 e 0 contas. Não existe plano gratuito.
- **Conta desativada/pendente** (`status = blocked`/`inactive`): paywall total (`expired = false`),
  desliga automações ao ser desativada e o worker também bloqueia os eventos dela.
- **Usuário comum sem plano (`plan = free`)**: paywall; `expired = true` quando `accessExpiredAt`
  está preenchido (venceu/foi revogado) ou `false` para quem nunca teve plano. O painel
  redireciona para `/planos` e as rotas de recurso respondem `403 PLAN_RESOURCE_REQUIRED`; rotas de
  plano ativo (ex.: `/dashboard/summary`) respondem `403 PLAN_REQUIRED` via `requireActivePlan()`.
- **Rotina diária** `expireOverdueSubscriptions()`:
  - roda no boot e a cada 24h no processo contínuo da VPS (`server.ts`);
  - `POST /plan/expire` (admin) e `POST /plan/expire-cron` (segredo) permitem disparo manual/cron;
  - envia aviso de vencimento por e-mail no dia (fuso `America/Sao_Paulo`, idempotente por
    `planExpiryNotifiedFor`) para Gift e assinatura, com botão “Renovar plano” → `/planos`;
  - Gift vencido: `manualAccess = false`, `accessExpiredAt = now`, preserva `plan`/
    `accessExpiresAt` como histórico e desliga as automações;
  - assinatura paga vencida (além da tolerância de 24h): rebaixa para `free`, marca
    `accessExpiredAt = now`, limpa `accessExpiresAt`, atualiza as assinaturas para `unpaid` e
    desliga as automações; preserva admin e `manualAccess` ativo;
  - retorno: `{ checked, downgraded, skippedAdmin, skippedManual, giftsExpired,
    automationsDeactivated, notified }`.

- **Após pagar**: `updatePlan` do webhook Cakto ativa o plano e limpa os campos de vencimento/Gift,
  mas **não religa automações** de quem estava sem acesso (reativação manual no painel); renovação
  de quem já estava ativo mantém as regras ligadas.

## 4. Endpoints

### Planos

| Método | Rota | Acesso |
| --- | --- | --- |
| GET | `/catalog/plans` | público (ativos); `?all=1` + admin inclui inativos |
| POST | `/catalog/plans` | admin (nome, código, descrição, preço > 0, cota >= 1, contas >= 1, features, resources, ativo, posição); máximo 3 ativos (`PLAN_LIMIT_REACHED`) |
| PUT | `/catalog/plans/:planId` | admin (mesmos campos; código travado); preço > 0, cota >= 1, reativar respeita limite de 3 ativos |
| DELETE | `/catalog/plans/:planId` | admin; com usuários = arquiva (`active:false`), sem usuários = exclui; `free` não existe no catálogo |
| GET | `/plan/resources` | público (rótulos dos recursos) |
| GET | `/plan/access` | autenticado (plano + recursos efetivos + cota + labels) |
| POST | `/plan/expire` | admin: executa a verificação de assinaturas agora |
| POST | `/plan/expire-cron` | cron externo: mesmo efeito, autenticado por `x-webhook-secret` ou `secret` |

`free` é o sentinela de sem plano e não tem documento em `tb_plans`; o código do plano não muda após a criação.

### Usuários (admin)

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/users` | lista com `status`, `emailVerified`, `plan`, `type`, `createdAt`, `manualAccess`, `isGift`, `giftExpired`, `accessExpiresAt`, `accessExpiredAt` |
| POST | `/users` | cria conta pendente (`inactive`, `emailVerified=false`); aceita `plan`, `gift?` (padrão `true` para plano pago), `giftPlan?`, `giftDays?` (1–3650; padrão 90) |
| PUT | `/users/:userId` | atualiza nome, e-mail, senha (opcional; vazia com `sendCredentials` gera nova), tipo, plano/início de Gift (`gift`, `giftPlan`, `giftDays`; `plan: 'gift'` espelha `giftPlan` ou Pro) e status |
| PATCH | `/users/:userId/password` | admin: redefine a senha do usuário (senha manual, `generate: true` ou `sendEmail: true` com senha vazia gera/enviar) |
| PATCH | `/users/:userId/type` | define `user` ou `admin` (admin não pode rebaixar a si mesmo) |
| PATCH | `/users/:userId/plan` | troca só o plano; `plan: 'gift'` + `giftPlan` (Criador/Pro/Agência) ou `gift: true` + `plan` pago concede Gift com `type=user`; `gift: false` remove; `giftDays` define a validade (omitido preserva; novo Gift = 90 dias) |
| PATCH | `/users/:userId/status` | `active`, `inactive` (pendente de e-mail) ou `blocked` (desativado); ao sair de `active` desliga as automações; admin não pode desativar a si mesmo |
| GET | `/users/me` | perfil autenticado |
| PUT | `/users/me` | próprio nome |
| PUT | `/users/me/password` | própria senha |
| PUT | `/users/me/preferences` | preferências (`weeklyEmailEnabled`) |
| GET | `/users/me/privacy` | resumo LGPD (`user`, `counts`, `stored`, `notStored`) |
| GET | `/users/me/data` | cópia JSON completa dos dados do usuário |
| DELETE | `/users/me` | exclui a própria conta e os dados em cascata |

Regras: e-mail único; senha mínima de 8; admin não desativa nem remove o próprio acesso de
administrador; conta `blocked` não loga e perde acesso imediato mesmo com token antigo.

**Origem das contas e administradores.** Não há cadastro público: `POST /auth/register` responde
`403 REGISTRATION_DISABLED` (para assinar, o usuário acessa `/assinar` no front, escolhe o plano e
passa pelo checkout da Cakto, cujo webhook cria a conta). Contas são criadas somente (a) pelo
**administrador** em
`POST /users` ou (b) pelo **webhook da Cakto** em compras aprovadas. Em ambos os casos a conta
nasce **pendente** (`status=inactive`, `emailVerified=false`), recebe um e-mail com link/código de
validação (`/validate?token=...`); ao validar, a conta é ativada e uma **nova senha forte é gerada
e enviada por e-mail** (`sendAccessCredentialsEmail`). A promoção a admin vem de:

- `ADMIN_EMAILS` (lista separada por vírgula, padrão `pedroorf@gmail.com`): aplicada na
  inicialização e no login; o dono também recebe `pro` + `manualAccess`;
- painel de gestão, por um admin já existente.

Contas que tenham virado admin pelo antigo comportamento “primeiro usuário vira admin” são
rebaixadas automaticamente quando estão fora da lista e não têm concessão manual do painel.
Com `ADMIN_STRICT=true`, qualquer admin fora de `ADMIN_EMAILS` volta a ser usuário comum.

### Confirmação de e-mail

1. Toda conta nova (criada pelo admin em `POST /users` ou pelo webhook Cakto) nasce pendente:
   `status=inactive`, `emailVerified=false`, com código aleatório de 32 bytes (hash SHA-256 no
   banco, validade de **30 minutos**) e recebe um e-mail de validação (`/validate?token=...`).
   O cadastro público `POST /auth/register` está desativado (`403 REGISTRATION_DISABLED`);
   `POST /auth/resend-verification` reenvia o código para contas pendentes.
2. O e-mail aponta para `APP_URL/validate?token=...` (front). A tela `/validate` chama
   `POST /auth/verify-email`, que ativa a conta (`status=active`, `emailVerified=true`), apaga o
   código, gera uma **nova senha forte** (`generatePassword(14)`, hash bcrypt), envia um **novo
   e-mail com a senha/dados de acesso** (`sendAccessCredentialsEmail`, com o `planLabel` do plano)
   e devolve a sessão. A resposta inclui `passwordEmailDelivered` (indica se o e-mail da senha foi
   entregue). **Desativado pelo admin (`blocked`) não é reativado pela validação**: o endpoint
   responde 403 e preserva o bloqueio; o admin precisa reativar antes.
3. Código vencido é apagado do banco: na tentativa de uso, no reenvio, no cadastro e na limpeza
   periódica do boot/24h. Ele nunca pode ser reutilizado.
4. Enquanto não confirmar, o login responde `403` com `code: "EMAIL_NOT_VERIFIED"` e o e-mail —
   a tela de login mostra o aviso e o botão **“Reenviar link de confirmação”**.
   `POST /auth/resend-verification` responde de forma genérica para não revelar contas; só não
   reenvia para e-mail já confirmado ou conta `blocked` (desativada). Ativar manualmente uma
   conta ainda não confirmada não pula a validação: o login continua exigindo o código do e-mail.
5. O hook `authMiddleware` (aplicado a todas as rotas autenticadas) relê do banco a cada
   requisição: `status`, `emailVerified`, `type` e `plan`. Conta `blocked`, não confirmada ou
   inativa recebe `403` com código estável; o acesso por recurso continua em
   `requirePlanResource`, e o nível em `requireAdmin`.
6. Contas antigas (sem o campo) são marcadas como confirmadas na migração para não perder acesso.
   Contas novas do admin ou do webhook Cakto seguem o fluxo pendente → validação de e-mail →
   ativação + e-mail com senha.

### Exportação

| Método | Rota | Acesso |
| --- | --- | --- |
| GET | `/export/capabilities` | autenticado; retorna `canExport`, `resources`, plano e assinatura |
| GET | `/export/all` | `exportData` para usuários comuns (Pro/Agência); admin passa sempre; retorna todos os dados do usuário |

O bundle de `/export/all` inclui conta, contas sociais (sem tokens), automações, links curtos,
cliques, interações, períodos de uso/cota e pedidos. O front gera PDF/CSV/XLSX no navegador.

### Webhook Cakto (pagamento)

`POST /api/v1/payments/webhooks/cakto` (público; corpo CRU com `express.raw`, limiter dedicado de
1000 req/min, montado em `server.ts` antes do `express.json()`). Contrato completo em
[`INTEGRACAO_CAKTO.md`](INTEGRACAO_CAKTO.md).

- **Autenticação fail-closed:** HMAC-SHA256 `X-Cakto-Signature: v1=<hex>` sobre
  `${X-Cakto-Timestamp}.${corpoCru}` (tolerância `CAKTO_WEBHOOK_TOLERANCE_SECONDS`, default 300,
  faixa 30–900) ou fallback pelo `secret` do corpo somente sem headers de assinatura
  (`CAKTO_ALLOW_BODY_SECRET`, default `true` em dev e `false` em `PRODUCTION`), em tempo
  constante. Com headers presentes, HMAC inválido → `401` sem fallback. Sem
  `CAKTO_WEBHOOK_SECRET` → `503`. Segredo nunca é logado nem persistido.
- **Payload:** `{ event, data, secret? }`; `data` objeto ou array (Webhook V2 → 1 evento por
  pedido). Allowlist sanitizada (sem segredo, documento, telefone, endereço ou cartão) em
  `tb_caktoEvents`; idempotência por `providerEventKey` derivada (ex.: `event:orderId` ou
  `event:orderId:current_period`).
- **Eventos e efeitos:**

| Eventos | Efeito |
| --- | --- |
| `purchase_approved`, `subscription_created`, `subscription_renewed`, `subscription_late_recovered` | aplica o plano do mapeamento local; `manualAccess=false`, `accessExpiresAt=null`, `accessExpiredAt=null`, `planExpiryNotifiedFor=null`, `planSource=webhook`; cria conta se o comprador não existir; se o usuário estava sem acesso, desliga as automações (reativação manual) |
| `subscription_paused`, `subscription_canceled` | assinatura `status=canceled`, `cancelAtPeriodEnd=true`; mantém o plano até o fim do período pago |
| `subscription_late`, `subscription_renewal_refused` | assinatura `status=past_due`; não revoga na hora |
| `refund`, `chargeback` | revoga para `free` = sem plano/sem acesso com `accessExpiredAt=now`, `accessExpiresAt=null` e automações desligadas (preserva Gift ativo `manualAccess=true` e nunca altera admin) |
| `checkout_abandonment`, `initiate_checkout`, `pix_gerado`, `boleto_gerado`, `picpay_gerado`, `purchase_refused`, `purchase_email_failed`, `refund_requested`, `dispute_defense_requested`, `smart_installment_refused` e demais | `IGNORED` (sem efeito no acesso) |

- **Plano pelo mapeamento local (3 planos pagos):** o plano concedido vem SOMENTE de
  `tb_caktoMappings` (`offer.id` tem prioridade sobre `product.id`), e apenas `criador`, `pro` e
  `agencia` (planos pagos ativos) são aceitos; `free` e planos não previstos são recusados. Sem
  mapeamento ativo → `FAILED (unmapped-product)`, nada é concedido, e o admin cadastra o
  mapeamento e clica em **Reprocessar**. O plano vem do mapeamento local, nunca de variáveis de
ambiente por produto.
- **Compra de quem ainda não tem conta:** a conta é criada com plano pago, `status=inactive`,
  `emailVerified=false`, `planSource=webhook`, senha inicial inutilizável (hash aleatório não
  divulgado) e recebe o e-mail de validação com link/código (`sendEmailVerificationEmail`,
  aguardado com timeout curto de 4s). Ao validar o e-mail (`POST /auth/verify-email`), a conta é
  ativada e recebe um **novo e-mail com a senha gerada** (`sendAccessCredentialsEmail`). O envio
  do e-mail de validação não bloqueia o processamento e não desfaz a conta se falhar.
- **Ordenação e idempotência:** evento mais antigo que `lastEventAt` não sobrescreve o estado
  (`IGNORED / stale-event`); claim atômico (`processingAt`, lease 60s); reentrega duplicada não
  reprocessa; "Reprocessar" só vale para `FAILED`/`RECEIVED` e não duplica concessão.
- **Processamento:** o webhook registra e responde `200 { received, created, duplicates }`; fila
  FIFO em memória drena em background (sweep no boot e a cada 15 min no processo contínuo; em
  ambiente sem processo contínuo aguarda até 5s e o admin tem **Processar pendentes** / **Reprocessar**).

#### Admin API Cakto (`/api/v1/payments/cakto`, `authMiddleware + requireAdmin`)

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/status` | configuração/contadores sem segredos (`configured`, `webhookUrl`, `toleranceSeconds`, `retentionDays`, `counts`) |
| POST | `/process` | processa eventos `RECEIVED` pendentes (útil para reprocessar pendências manualmente) |
| GET | `/events?status=&event=&q=&limit=&offset=&from=&to=` | lista paginada com resumo (sem payload completo) |
| GET | `/events/:id` | evento completo com payload sanitizado |
| POST | `/events/:id/retry` | reprocessa `FAILED`/`RECEIVED` (idempotente) |
| DELETE | `/events/:id` | remove um log de evento |
| POST | `/events/delete` | exclusão em massa por `ids`, filtros, `olderThanDays` ou `all=true` |
| GET | `/mappings` | mapeamentos + planos pagos ativos (`criador`, `pro`, `agencia`) |
| POST | `/mappings` | cria/upsert `{ externalId, kind?, label?, planCode }` |
| PUT | `/mappings/:id` | edita `{ externalId?, kind?, label?, planCode?, active? }` |
| DELETE | `/mappings/:id` | remove mapeamento |

### Webhook da Meta (comentários)

`GET /social-accounts/webhooks/meta` faz a verificação `hub.challenge` com `META_WEBHOOK_VERIFY_TOKEN`.
`POST /social-accounts/webhooks/meta` valida `x-hub-signature-256` com `META_APP_SECRET` sobre o corpo bruto
(`req.rawBody`), aceita `object` `instagram` ou `page`, ignora outros objetos com 200 e
enfileira cada mudança dos campos `comments`, `feed` e `mentions` em `tb_webhookQueue` com
idempotência por `externalEventId` (`${platform}:${eventId}`). O processamento é feito pela
fila FIFO — ver `WEBHOOKS_E_FILA_FIFO.md`.

### Fila FIFO (admin/cron)

| Método | Rota | Acesso |
| --- | --- | --- |
| GET | `/queue/stats` | admin: `pending`, `processing`, `failed`, `workerRunning` |
| POST | `/queue/run` | admin: processa `batches` (1 a 10) lotes agora |
| POST | `/queue/poll` | admin: busca comentários novos via Graph API (fallback do webhook) e processa a fila; `batches` opcional (padrão 5) |
| POST/GET | `/queue/cron` | cron externo autenticado por `CRON_SECRET` (Bearer) ou `PAYMENT_WEBHOOK_SECRET` (segredo alternativo de rotinas agendadas); busca comentários (fallback) e processa até 5 lotes; se o serviço contínuo já estiver ativo, não duplica a busca e responde `skipped: true` |

## 5. Ambiente administrativo (front)

Rota `/gestao` (somente `admin`), com navegação por abas:

| Aba | Conteúdo |
| --- | --- |
| Serviços | CRUD do catálogo da loja |
| Pedidos | confirmação de pagamento e status |
| Usuários | cadastro, edição, ativação/desativação/bloqueio, tipo e plano |
| Planos | CRUD de planos, ativar/desativar, excluir/arquivar, cota, contas e recursos |
| Fila e webhooks | estatísticas da fila FIFO + “Processar lote agora”; webhook Cakto (URL, configurado/sem segredo, tolerância, retenção, contadores, “Atualizar”/“Processar pendentes”); mapeamento produto/oferta → plano pago (Criador/Pro/Agência) com toggle/editar/excluir; eventos Cakto com filtro por status, busca, paginação, Reprocessar (FAILED/RECEIVED), Ver payload, excluir |

Cards de topo: total de usuários, ativos, desativados e planos ativos.

### Planos

- “Novo plano” (até 3 ativos): nome, código, descrição, preço > 0, cota mensal de execuções
  (>= 1), máximo de contas sociais, posição, benefícios e **switches de recursos**.
- Editar: mesmos campos (código travado) e recursos.
- Ativar/desativar: botão de energia na linha.
- Excluir: se houver usuários, arquiva; se não, remove.
- `free` não está no catálogo comercial (é o sentinela de sem plano) e não pode ser criado.
- **Verificar assinaturas**: executa `POST /plan/expire` na hora e mostra assinaturas vencidas,
  Gifts vencidos, automações desligadas e avisos por e-mail entregues (admins e Gifts ativos são
  preservados).

### Usuários

- “Novo usuário”: nome, e-mail, **tipo** (`Usuário comum`/`Administrador`) e plano
  (Sem plano, Criador, Pro, Agência ou **Gift (cortesia)** — padrão ao criar). Ao escolher Gift o
  admin define o **plano espelhado** (Criador, Pro ou Agência) e os **dias de validade** (padrão
  90); Gift não tem acesso admin e fica fora da vitrine. **Não há senha inicial**: a conta nasce pendente
  (`status=inactive`, `emailVerified=false`), recebe e-mail com link/código de validação e, ao
  validar, é ativada e recebe um **novo e-mail com a senha gerada** (`POST /auth/verify-email`).
  O status inicial fica travado em `P · Pendente (aguardando e-mail)`.
- Editar (usuário existente): nome, e-mail, senha opcional (vazia mantém a atual), tipo, plano
  (incluindo **Gift (cortesia)**, com plano espelhado e dias de validade), status e opção **Enviar
  credenciais por e-mail**. Se marcada e a senha ficar vazia, a API gera uma nova senha forte, troca
  a senha e envia as credenciais. O formulário envia `gift: true` + `plan` pago espelhado para Gift
  (e `giftDays` quando preenchido) e `gift: false` para planos comuns.
- A lista de usuários tem controles na linha:
  - **Tipo** (`Usuário`/`Admin`): altera via `PATCH /users/:id/type`; o admin não pode remover o
    próprio acesso administrativo.
  - **Plano** com as opções Sem plano, Criador, Pro, Agência e **Gift (Criador/Pro/Agência)**: Gift
    envia o `plan` pago espelhado + `gift: true`; o usuário vira `type=user` (Gift nunca tem acesso
    administrativo). O modal de edição permite ajustar o plano espelhado e os dias de validade
    (novo Gift = 90 dias; em branco na edição preserva a data atual). Gift não existe no catálogo
    comercial (`GET /catalog/plans`) nem na página de vendas.
  - **A/D**: botão **Ativar/Desativar** alterna `active` ↔ `blocked` (`D · Desativado`). O status
    `inactive` fica reservado ao cadastro pendente de confirmação de e-mail (`P · Pendente
    (e-mail)`). O admin não pode desativar a própria conta (botão desabilitado + API 400);
    desativados não logam e tokens antigos recebem 403.
  - Selos **Gift** (ativo), **Gift vencido** (data expirada) e **Plano vencido** (assinatura/Gift
    encerrado com `accessExpiredAt`); a linha mostra a data de validade/vencimento do Gift.
- A resposta de criação inclui `verificationSent` (e `verificationUrl` só em desenvolvimento sem
  provedor). A edição inclui `generatedPassword` quando a API gerou a senha e `credentialsEmail:
  { sent, delivered }` quando o envio foi pedido; o admin vê a senha gerada no painel somente
  quando o e-mail não foi entregue (para repassar por canal seguro).
- **Alterar senha do usuário**: senha manual ou botão **Gerar senha forte**; opção **Enviar a
  nova senha por e-mail**; se o campo ficar vazio com o envio marcado, a API gera a senha. Toda
  troca de senha (admin, autoatendimento ou recuperação) apaga o token de recuperação pendente.
- **Recuperação de senha na tela de login**: link “Esqueci a senha” → `/esqueci-senha` →
  `/redefinir-senha?token=...`; token de 32 bytes com hash SHA-256 no banco, validade de 1 hora,
  consumo atômico (uso único) e exclusão do hash assim que a nova senha é definida.
- O próprio admin não pode remover o próprio tipo de administrador nem se desativar.
- Admin não paga plano e tem todos os recursos, **incluindo exportação**, sem limite de uso;
  o tipo é o campo `type` do usuário.
- Troca rápida de plano no seletor da linha.
- Ativar/desativar com um clique.
- Bloqueado: login retorna “Conta bloqueada” e tokens antigos recebem 403.

### Disparos em lote (broadcast)

- Recurso `broadcasts` (Pro/Agência; Criador bloqueado com `403 PLAN_RESOURCE_REQUIRED`).
- Público: contatos que já interagiram (`tb_interactionLogs` com `status=SENT`), deduplicados e
  excluindo a própria conta; a API oficial da Meta não lista todos os seguidores.
- Fila: `tb_broadcastQueue` com o mesmo modelo FIFO (claimToken, attempts, nextRunAt, retry);
  cada job é um lote de até 100 destinatários e os jobs são agendados a cada 15 min. Worker em
  loop (`startBroadcastQueueWorker`, `QUEUE_WORKER_ENABLED`) + `POST /broadcasts/cron`.
- Cada DM consome 1 execução (admin não consome); cota esgotada, token inválido, conta inativa,
  perda do recurso, 5 falhas seguidas ou falha definitiva do job pausam a campanha. Só uma
  campanha `SENDING` por conta; pausa/cancelamento incrementa `generation` para invalidar jobs
  antigos. Exclusão de conta remove campanhas/destinatários/jobs. Ver `DISPAROS_EM_LOTE.md`.

## 6. Exportação (PDF/CSV/XLSX)

Página `/exportar`:

- **Sem plano e Criador**: botões desabilitados e aviso de upgrade (exportação é recurso Pro/Agência).
- **Pro/Agência**: baixa PDF completo (seções), CSV completo (coluna `secao`) e XLSX
  (uma aba por seção).
- **Admin**: exporta sempre (`canExport = true`), independentemente do plano; para usuários comuns
  a API responde 403 quando o plano não tem `exportData`.
- `assertCanExport(plan, allowed)` é chamado dentro das funções de geração, além do botão e da API.
- Usuário com plano pago vencido cai para `free` (sem acesso) e perde todos os recursos até regularizar.

Conteúdo: conta, contas sociais (sem tokens), automações, links curtos, cliques, interações,
cotas e pedidos. O download JSON em Configurações/Privacidade (`/users/me/data`) é um direito
LGPD e não depende do recurso de exportação.

## 7. Migração e configuração

- `migratePlanCatalog()` roda no boot/primeira requisição:
  - `plus`/`basic` → `criador` (planos e usuários);
  - cria/atualiza SOMENTE o catálogo pago `criador`, `pro`, `agencia` com preço, cota, contas,
    recursos, destaque e benefícios padrão; remove o antigo documento `free` de `tb_plans`;
  - banco novo (vazio) cria os 3 planos; na migração de catálogo antigo garante os 3 uma única vez;
    depois de removido/desativado pelo admin, um plano não é recriado no boot;
  - converte `entitlements.exportData` em `resources`; preenche todos os recursos e remove o
    campo antigo;
  - aplica a matriz versão 9 (preços de validação R$ 29,90 / R$ 69,90 / R$ 149,90 + recurso
    `broadcasts` no Pro/Agência) quando `PLAN_MATRIX_VERSION` muda.
- `migrateUserTypes()` converte o antigo `role` em `type` (`admin`/`user`) e remove `role`.
- `expireOverdueSubscriptions()` roda no boot e a cada 24h no processo contínuo da VPS; fora
  dele (ou para disparo manual), use `POST /plan/expire-cron` (cron) com `CRON_SECRET` ou
  `PAYMENT_WEBHOOK_SECRET`.
- `CAKTO_WEBHOOK_SECRET`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `TOKEN_ENCRYPTION_KEY`,
  `CRON_SECRET` (e `PAYMENT_WEBHOOK_SECRET` se usado em crons) devem ser definidos em produção.
- O dono (`ADMIN_EMAILS`, padrão `pedroorf@gmail.com`) fica no `pro` com `manualAccess=true`,
  tipo admin, `planSource=admin` e sem expiração de Gift (campos de validade nulos).

## 8. Arquivos principais

API:

```
src/constants/planAccess.ts                 catálogo de recursos, cotas, preços e defaults (matriz v9; sem plano gratuito)
src/domains/schemas/tb_users.ts             type, status, plan, manualAccess, accessExpiresAt, accessExpiredAt, planExpiryNotifiedFor
src/domains/schemas/tb_plans.ts             resources, monthlyQuota, maxSocialAccounts
src/domains/schemas/tb_subscriptions.ts     assinaturas
src/domains/schemas/tb_usagePeriods.ts      consumo mensal de execuções
src/domains/schemas/tb_caktoEvents.ts       log/idempotência do webhook Cakto (payload sanitizado)
src/domains/schemas/tb_caktoMappings.ts     mapeamento produto/oferta Cakto → plano pago
src/middleware/auth.middleware.ts           JWT + type/status no banco
src/modules/plans/planAccessService.ts      getPlanAccess/requirePlanResource/consumeMonthlyAction
src/modules/plans/planRouter.ts             /plan/resources, /plan/access, /plan/expire
src/modules/plans/subscriptionExpirationService.ts  rotina diária (avisos por e-mail, Gift e assinaturas, desliga automações)
src/modules/catalog/catalogSeed.ts          seed/migração do catálogo de planos
src/modules/catalog/catalogController.ts    CRUD de planos e produtos
src/modules/users/userController.ts         CRUD/type/status/preferências/privacidade
src/modules/users/userMigration.ts          role → type
src/modules/export/exportController.ts      exportação completa (bundle JSON)
src/modules/payments/cakto/                 webhook Cakto + mapeamento local + processador + admin API
src/modules/webhooks/metaWebhookController.ts  webhook oficial da Meta (comentários → fila FIFO)
src/modules/broadcasts/                     disparos em lote: audiência, fila FIFO de lotes, worker e admin
```

Front:

```
src/hooks/usePlanAccess.ts                  acesso efetivo
src/components/PlanGate.tsx                 gate de rota + tela de upgrade
src/components/AppShell.tsx                 cadeado nos itens de menu + card de cota
src/pages/Admin.tsx                         ambiente administrativo (abas + fila)
src/pages/Export.tsx                        exportação PDF/CSV/XLSX
src/lib/catalog.ts                          labels e canAccessResource
src/lib/exportBundle.ts                     geração dos arquivos + assertCanExport
src/types.ts                                contratos de plano/recurso/cota
```

## 9. Checklist de verificação

- Sem plano (`free`): `GET /plan/access` = recursos todos `false`, cota 0, contas 0; `/automacoes`,
  `/contas`, `/links`, `/atividade`, `/loja`, `/broadcasts`, `/export/all`, `/dashboard/summary` e
  `/dashboard/analytics` respondem 403; `/` redireciona para `/planos` no front.
- Criador (R$ 29,90 / 3.000 execuções): automações/contas/links/loja liberados; `/atividade`
  liberada; `analytics`, `exportData` e `broadcasts` bloqueados (exportação/disparos 403; botões
  desabilitados).
- Pro (R$ 69,90 / 15.000) e Agência (R$ 149,90 / 100.000): exportação 200 e PDF/CSV/XLSX com os
  dados; analytics e disparos em lote liberados; limites de contas 3 e 5 respeitados; acima do
  limite a API responde 403/409 com mensagem de plano.
- Gift (Criador/Pro/Agência) (`plan` pago espelhado + `manualAccess=true` + `accessExpiresAt`,
  `type='user'`): mesmo acesso, cota e contas do plano escolhido, porém `isGift=true` e
  `expiresAt=accessExpiresAt`; `gift:false` no admin remove a cortesia e volta ao paywall sem
  assinatura. Ao vencer (`accessExpiresAt <= agora`) `GET /plan/access` retorna paywall
  (`expired=true`, `isGift=true`, `expiresAt`), a rotina grava `manualAccess=false` +
  `accessExpiredAt` e desliga as automações, e o e-mail de vencimento é enviado no dia. Pagar
  reativa o plano, mas as automações só voltam quando religadas manualmente. Gift ativo não é
  revogado por estorno; nunca tem acesso administrativo e não aparece no catálogo/vendas.
- Admin: todos os recursos, `canExport=true`, exportação 200 mesmo sem plano pago, `isAdmin=true`,
  `isGift=false`; não consome cota no worker.
- Admin sempre exporta (`GET /export/all` = 200, `canExport=true`), mesmo que o plano do admin
  seja Criador ou o sentinela `free`; demais recursos seguem liberados por bypass.
- Admin desliga um recurso em um plano: usuários daquele plano perdem o recurso; admin continua
  com acesso total (`GET /plan/access` do admin reflete todos `true`/`canExport=true`).
- Admin cria usuário, bloqueia (login e token antigo bloqueados), reativa e troca o plano.
- Admin cria usuário com `type=admin`: não paga e acessa todos os recursos, salvo exportação sem
  recurso.
- Assinatura/Gift vencidos: `GET /plan/access` retorna `plan=free`, `expired=true`, `expiresAt`,
  recursos todos `false`, cota 0 e 0 contas (paywall), o worker desliga as automações e o front
  exibe o modal de renovação com botão para `/planos`. A rotina diária grava `accessExpiredAt`,
  rebaixa assinatura paga para `free`, preserva o plano espelhado do Gift vencido como histórico e
  envia o aviso por e-mail no dia do vencimento (idempotente). Após pagamento as automações seguem
  desligadas até o usuário religá-las manualmente.
- Admin cria plano customizado (respeitando limite de 3 ativos e preço/cota > 0), atribui a um usuário, exclui (arquiva) e confere recursos; tentar criar 4º plano ativo retorna 400 PLAN_LIMIT_REACHED.
- Webhook: ativa, duplica, cancela, expira e reenvia evento não processado; admin não é alterado.
- Cota: ao atingir `monthlyQuota`, novas interações ficam `SKIPPED_QUOTA` e a cota exibida em
  `/plan/access` permanece limitada ao total.
- `tsc`, build e testes da API sem erros.
