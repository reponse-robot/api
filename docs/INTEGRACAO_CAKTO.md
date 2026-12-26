# Integração Cakto — webhook, mapeamento de planos e admin

> **Status:** implementada em 20/12/2026. O webhook de pagamento é dedicado:
> `POST /api/v1/payments/webhooks/cakto`, no padrão `<modulo>/webhooks/<provider>`.

## 1. Princípios

| Regra | Consequência |
| --- | --- |
| **Fail-closed** | Sem `CAKTO_WEBHOOK_SECRET` o webhook responde `503` e não processa. Produto/oferta sem mapeamento ativo → `FAILED (unmapped-product)` e **nada é concedido**. |
| **"Quem manda é o código"** | O plano concedido vem **somente** do mapeamento local em `tb_caktoMappings` (`offer.id` tem prioridade sobre `product.id`). Nunca do nome do produto, do nome da oferta ou do valor pago. |
| **Só os 3 planos pagos** | O mapeamento só aceita `criador`, `pro` ou `agencia` (planos pagos ativos de `tb_plans`). `free` e planos não previstos são recusados pela API. `free` é apenas o sentinela interno de "sem plano / sem acesso" (não há plano gratuito). |
| **Registro completo** | Comprador sem conta é criado com o plano pago, `status=inactive`, `emailVerified=false`, `planSource=webhook`, e recebe e-mail de validação (`/validate?token=...`). Ao validar o e-mail, a conta é ativada e um novo e-mail com a senha gerada (`sendAccessCredentialsEmail`) é enviado. |
| **LGPD / minimização** | Persistimos apenas a allowlist sanitizada: sem `secret`, documento (CPF/CNPJ), telefone, endereço, nascimento ou bloco de cartão/meio de pagamento. E-mail/nome são mantidos para correlação e suporte; retenção configurável. |
| **Idempotência** | Chave única derivada por evento/pedido em `tb_caktoEvents.providerEventKey`. Reentregas e "Reprocessar" não duplicam concessão. |
| **Gift (cortesia)** | `manualAccess=true` concede um dos planos pagos com validade em dias (`accessExpiresAt`, padrão 90), sem cobrança e fora do catálogo/vitrine. Ao vencer, bloqueia o acesso, desliga as automações e envia aviso por e-mail; a revogação por `refund`/`chargeback` preserva o Gift ativo (`manualAccess=true`); uma compra aprovada na Cakto ativa a assinatura paga (`manualAccess=false`, limpa `accessExpiresAt`/`accessExpiredAt`) e não religa automações de quem estava sem acesso. Detalhes em `PLANOS_E_COTAS.md` §3.1 e §6. |
| **Admin nunca é alterado** | Admin não muda de plano, não é rebaixado e não perde acesso por webhook (e tem todos os recursos, incluindo exportação). Gift ativo (`manualAccess=true`) também é preservado na revogação. |

## 2. Arquitetura

```
API/src/modules/payments/cakto/
  caktoSignature.ts          HMAC (corpo cru) + fallback `secret` do corpo + 503 sem segredo
  caktoPayload.ts            normalização (objeto/array V2), allowlist, extração, classificação de eventos, chave idempotente, datas
  caktoPlanResolver.ts       resolução oferta > produto; allowlist criador|pro|agencia
  caktoDefaultMappings.ts    seed único dos mapeamentos padrão (offer + product) dos 3 planos DMGo
  caktoMappingRepository.ts  CRUD do catálogo local (tb_caktoMappings)
  caktoEventRepository.ts    log/idempotência/claim (`processingAt` + `claimToken`)/listagem/retry/exclusão/expurgo
  caktoProcessorCore.ts      núcleo testável (deps injetáveis): locks, claim, e-mail com timeout, efeitos de domínio, reconciliação
  caktoProcessor.ts          fachada: fila FIFO em memória + deps reais (MongoDB/Mongoose, bcrypt, e-mail, locks)
  caktoRetention.ts          retenção dos logs (CAKTO_EVENTS_RETENTION_DAYS)
  caktoController.ts         webhook + rotas admin
  caktoAdminRouter.ts        rotas admin em /api/v1/payments/cakto
API/src/domains/schemas/
  tb_caktoEvents.ts          log idempotente dos eventos (payload sanitizado)
  tb_caktoMappings.ts        mapeamento produto/oferta Cakto → plano pago
  tb_appMigrations.ts        marcador de seed/migração única (ex.: mapeamentos padrão Cakto)
API/src/server.ts            monta POST/GET /api/v1/payments/webhooks/cakto ANTES do express.json()
API/scripts/dev-gateway.mjs  gateway local same-site opcional (npm run dev:gateway)
```

O webhook é montado em `server.ts` **antes** do `express.json()` com:

- limiter dedicado (`rateLimit` em memória, 1000 req/min por IP);
- `express.raw({ type: () => true, limit: '256kb' })` — o HMAC usa o corpo cru (bytes recebidos);
- middleware de conexão/migrações (`connectDB`, `migratePlanCatalog`, `migrateUserTypes`, `ensureDefaultCaktoMappings`);
- `CaktoController.receive`.

Rotas admin ficam no `router.ts` em `/api/v1/payments/cakto`, todas com `authMiddleware + requireAdmin`.

O log próprio de eventos Cakto (`tb_caktoEvents`) substitui a coleção genérica anterior, que não é mais escrita.

## 3. Variáveis de ambiente

| Variável | Padrão | Uso |
| --- | --- | --- |
| `CAKTO_WEBHOOK_SECRET` | — | Segredo(s) do webhook (HMAC e `secret` do corpo). Vários webhooks = segredos separados por **vírgula**. **Sem ele o webhook responde 503.** Nunca é logado nem persistido. |
| `CAKTO_ALLOW_BODY_SECRET` | `true` em dev / `false` em `PRODUCTION` | Aceita o `secret` do corpo como fallback SOMENTE quando não há headers de assinatura. Se `X-Cakto-Signature`/`X-Cakto-Timestamp` forem enviados, a assinatura precisa ser válida (sem fallback). |
| `CAKTO_WEBHOOK_TOLERANCE_SECONDS` | `300` | Tolerância do `X-Cakto-Timestamp` (anti-replay), faixa `30..900`. |
| `CAKTO_WEBHOOK_URL` | — | URL pública usada em log/diagnóstico (opcional; padrão `PUBLIC_API_URL + /api/v1/payments/webhooks/cakto`). |
| `CAKTO_EVENTS_RETENTION_DAYS` | `30` | Retenção dos logs do webhook em dias. `0` desliga o expurgo automático. |
| `PUBLIC_API_URL` | — | Base pública HTTPS da API, **sem barra final**. Deriva a URL padrão do webhook Cakto e o redirect OAuth. |
| `JWT_KEY` / `TOKEN_ENCRYPTION_KEY` | — / derivada de `JWT_KEY` em dev | Persistência de sessão/state OAuth e criptografia de tokens (ver §3.1). |

O plano vem do mapeamento local no banco (admin), não de variáveis de ambiente por produto, e o
segredo do webhook é `CAKTO_WEBHOOK_SECRET`. `PAYMENT_WEBHOOK_SECRET` permanece apenas para as
rotinas agendadas (`/plan/expire-cron`, `/queue/cron`, `/notifications/weekly-cron`).

### 3.1 Desenvolvimento com túnel cloudflared (somente API) e gateway same-site

O front **não** é exposto no túnel. Em dev:

1. `npm run dev` na **API** (porta `PORT`, padrão `2222`) e no **FRONT** (Vite em `5173`, proxy
   `/api → http://localhost:2222`).
2. `npm run dev:gateway` na **API**: sobe o gateway local em `http://localhost:<GATEWAY_PORT>`
   (default de exemplo `3000`, configurável por `GATEWAY_PORT`). Ele encaminha `/api*` para a API
   (`API_TARGET`, default `http://localhost:2222`) e os demais paths para o Vite (`FRONT_TARGET`,
   default `http://localhost:5173`), preservando headers (cookie, authorization, `set-cookie`,
   `x-forwarded-*`), query string, método, corpo cru (webhooks), status, redirects `Location` e
   WebSocket/HMR. O gateway **não altera a porta da API**.
3. `npx cloudflared tunnel --url http://localhost:<GATEWAY_PORT>` gera uma URL HTTPS
   `https://<algo>.trycloudflare.com`.
4. No `.env` da API: `PUBLIC_API_URL=https://<algo>.trycloudflare.com` (sem barra final).
   `META_OAUTH_REDIRECT_URI` derivado = `${PUBLIC_API_URL}/api/v1/social-accounts/oauth/callback`;
   webhook Meta = `${PUBLIC_API_URL}/api/v1/social-accounts/webhooks/meta`; webhook Cakto =
   `${PUBLIC_API_URL}/api/v1/payments/webhooks/cakto`.
5. Para testar OAuth no navegador, abra o front pela própria URL do túnel
   (`https://<algo>.trycloudflare.com`), pois front e API ficam no mesmo origin (cookie
   `HttpOnly; SameSite=Lax` do nonce OAuth continua válido). Em dev local sem túnel, front em
   `http://localhost:5173` e `FRONT_URL=http://localhost:5173`.

> **Limitação do cookie OAuth em dev:** front em `localhost:5173` e API em
> `https://<algo>.trycloudflare.com` são cross-site; o cookie `SameSite=Lax` não cruza esse fluxo.
> Não enfraquecemos o cookie em produção. Para testar OAuth com túnel, use o gateway same-site e
> abra o front pela URL do túnel (defina `FRONT_URL=https://<algo>.trycloudflare.com` nesse teste
> para o callback voltar ao mesmo origin). O fluxo de webhooks (Meta/Cakto) não depende de cookie.
>
> **Persistência em dev:** `JWT_KEY` vem do `.env` (não há segredo aleatório por processo) e assina
> o `state` OAuth; em dev, sem `TOKEN_ENCRYPTION_KEY`, a chave AES-256-GCM dos tokens é derivada de
> `JWT_KEY` (trocar `JWT_KEY` invalida state/tokens derivados). Sessão do usuário = JWT no
> `localStorage` (`dmgo.auth`) + usuário no MongoDB; sessão OAuth pendente em `tb_oauthSessions`
> (TTL, tokens criptografados); contas/tokens em `tb_socialAccounts`; mapeamentos/eventos Cakto em
> `tb_caktoMappings`/`tb_caktoEvents`. Reiniciar gateway/API ou trocar a URL efêmera do
> `trycloudflare` não perde dados no banco — apenas o cookie/`localStorage` daquele origin muda
> (basta abrir a nova URL e fazer login novamente).

## 4. Webhook — contrato

### 4.1 Endpoint

```
POST <PUBLIC_API_URL>/api/v1/payments/webhooks/cakto
Content-Type: application/json
```

| Item | Valor |
| --- | --- |
| Autenticação | HMAC nos headers (recomendado) ou fallback `secret` no corpo |
| Corpo | JSON cru, até **256 kb** |
| Limiter | 1000 req/min por IP (dedicado, antes do limiter global) |
| Resposta | `200 { success: true, data: { received, created, duplicates } }` após registrar os eventos |
| `GET` no mesmo caminho | Health/diagnóstico público sem segredos: `{ provider: 'cakto', ok, configured, path }` |

### 4.2 Autenticação (HMAC + fallback)

Headers enviados pela Cakto:

| Header | Valor |
| --- | --- |
| `X-Cakto-Timestamp` | unix time em **segundos** (aceita ms por robustez) |
| `X-Cakto-Signature` | `v1=<hmac_sha256(secret, "{timestamp}.{corpoCru}")>` |

```js
const expected = crypto
  .createHmac('sha256', secret)
  .update(`${timestamp}.`)
  .update(rawBody) // Buffer cru, NÃO o JSON reserializado
  .digest('hex')
```

- O digest usa o corpo **byte a byte** (`express.raw`), antes de qualquer parse.
- Tolerância anti-replay: `CAKTO_WEBHOOK_TOLERANCE_SECONDS` (default 300, faixa 30–900).
  Timestamp ausente/inválido/fora da tolerância → `401`.
- Comparação em tempo constante (`crypto.timingSafeEqual`) contra qualquer um dos segredos de
  `CAKTO_WEBHOOK_SECRET` (lista separada por vírgula).
- Fallback opcional (somente sem headers de assinatura): quando a requisição NÃO traz
  `X-Cakto-Signature` nem `X-Cakto-Timestamp`, o campo `secret` do corpo é comparado em tempo
  constante com os segredos configurados, se `CAKTO_ALLOW_BODY_SECRET` estiver ligado (default
  `true` em dev, `false` em `PRODUCTION`). Se qualquer header de assinatura estiver presente e o
  HMAC falhar (inválido/expirado/versão desconhecida), a resposta é `401` e o fallback NÃO é
  usado. O segredo **nunca** é logado, persistido (nem no payload sanitizado) ou devolvido.
- Sem `CAKTO_WEBHOOK_SECRET`: `503 PROVIDER_UNAVAILABLE` (fail-closed, também em desenvolvimento).
- Falha de autenticação: `401 AUTHENTICATION_REQUIRED`. JSON inválido/corpo vazio/sem
  `event`/`data`: `400 VALIDATION_ERROR`.

```bash
TS=$(date +%s)
BODY='{"event":"purchase_approved","secret":"SEU_SECRET","data":{...}}'
SIG=$(printf "%s.%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "SEU_SECRET" -hex | awk '{print $2}')
curl -X POST "https://<algo>.trycloudflare.com/api/v1/payments/webhooks/cakto" \
  -H "content-type: application/json" \
  -H "x-cakto-timestamp: $TS" \
  -H "x-cakto-signature: v1=$SIG" \
  -d "$BODY"
```

### 4.3 Envelope e Webhook V2

Envelope: `{ "event": "purchase_approved", "data": { ... }, "secret": "..." }`.

- `data` pode ser **objeto** (1 pedido) ou **array** (Webhook V2: principal + order bump/upsell/
  downsell numa única entrega). Cada elemento do array vira **um evento** em `tb_caktoEvents`
  (a resposta traz `received`, `created` e `duplicates`).
- `secret` é descartado antes de persistir.

Campos extraídos (`caktoPayload.ts`): `orderId` (`data.id` ou `data.order.id`), `orderStatus`
(`data.status` minúsculo), `email` (`data.customer.email` ou `data.customerEmail`, minúsculo),
`name` (`data.customer.name`), `productId`/`productName` (`data.product.id`/`name`), `offerId`
(`data.offer.id`), `amount` (`data.amount` numérico), `externalSubscriptionId`
(`data.subscription.id`), `currentPeriodEnd` (`data.subscription.next_payment_date` ou
`data.next_payment_date`), `eventAt` (ver abaixo).

`eventAt` deriva SOMENTE de campos de **ocorrência** do evento (nunca de `createdAt` em eventos
de assinatura, que é a criação da assinatura e pode ser anterior à última renovação):

- `refund` → `refundedAt` (fallback `updatedAt`);
- `chargeback` → `chargedbackAt` (fallback `updatedAt`);
- `subscription_canceled`/`subscription_paused` → `subscription.canceledAt`/`canceledAt`/`updatedAt`;
- `subscription_late`/`subscription_renewal_refused` → `updatedAt`;
- `subscription_created`/`subscription_renewed`/`subscription_late_recovered` → `paidAt`/`updatedAt`;
- `purchase_approved` → `paidAt`/`updatedAt`/`createdAt`/`created_at`.

Sem campo de ocorrência, o processador cai em `receivedAt`/agora com `hasExplicitEventTime=false`
e **não aplica** o teste de stale. Datas futuras (relógio do provedor adiantado) são limitadas ao
"agora". Quando há timestamp explícito e ele é mais antigo que `lastEventAt` da assinatura, o
estado não é sobrescrito (`IGNORED / stale-event`).

### 4.4 Eventos → ação

| Grupo | Eventos | Ação |
| --- | --- | --- |
| **Ativação/renovação** | `purchase_approved`, `subscription_created`, `subscription_renewed`, `subscription_late_recovered` | aplica o plano do mapeamento local; `manualAccess=false` (se era Gift, passa a ser assinatura paga), `accessExpiresAt=null`, `accessExpiredAt=null`, `planExpiryNotifiedFor=null`, `planSource=webhook`; cria conta se o comprador não existir; não religa automações (se o usuário estava sem acesso, as regras são desligadas para reativação manual) |
| **Cancelamento** | `subscription_paused`, `subscription_canceled` | assinatura `status=canceled`, `cancelAtPeriodEnd=true`; mantém o plano até o fim do período pago (o cron de expiração derruba depois) |
| **Inadimplência** | `subscription_late`, `subscription_renewal_refused` | assinatura `status=past_due`; não revoga na hora |
| **Revogação** | `refund`, `chargeback` | assinatura `canceled`; usuário volta para `free` = sem plano/sem acesso, `accessExpiredAt=now`, `accessExpiresAt=null` e automações desligadas (preserva Gift ativo `manualAccess=true` e nunca altera admin) |
| **Ignição (sem efeito)** | `checkout_abandonment`, `initiate_checkout`, `pix_gerado`, `boleto_gerado`, `picpay_gerado`, `purchase_refused`, `purchase_email_failed`, `refund_requested`, `dispute_defense_requested`, `smart_installment_refused`, `openfinance_nubank_gerado`, `oxxo_gerado`, `spei_gerado`, `pse_gerado`, `nequi_gerado`, `pix_expirado` | registra `IGNORED` (`not-actionable`) |
| **Desconhecidos** | qualquer outro | registra `IGNORED` (`unsupported-event`) |

### 4.5 Allowlist (LGPD) — o que é persistido

`payload` em `tb_caktoEvents` guarda **somente** caminhos permitidos:

- Pedido/valores: `id`, `refId`, `status`, `offer_type`, `checkout`, `callback`, `parent_order`,
  `affiliate`, `baseAmount`, `amount`, `currency`, `fees`, `discount`, `charged_fees`, `interest`,
  `additionalInstallmentInterest`, `installments`, `couponCode`, `reason`, `paymentMethod`,
  `paymentMethodName`.
- Datas: `createdAt`, `created_at`, `due_date`, `paidAt`, `refundedAt`, `chargedbackAt`,
  `canceledAt`.
- Cliente (mínimo): `customer.id`, `customer.name`, `customer.email` (e `customerEmail` do
  `checkout_abandonment`).
- Produto/oferta/assinatura: `product.id`, `product.short_id`, `product.name`, `product.type`,
  `product.status`, `offer.id`, `offer.name`, `offer.price`, campos `subscription.*` (id, status,
  current_period, recurrence_period, next_payment_date, start_date, end_date, canceledAt,
  paymentMethod, paid_payments_quantity, trial_days), `next_payment_date`, `subscription_period`,
  rastreio `sck`/`utm_*`.

**Nunca persistidos:** `secret`, `customer.phone`, `customer.docType`, `customer.docNumber`,
`customer.birthDate`, endereço, `shipping`, blocos `card`/`pix`/`boleto`/`picpay`/etc.,
`commissions`, `fbc`/`fbp`.

### 4.6 Idempotência

A Cakto não envia id de evento; a chave `providerEventKey` (índice único) é derivada:

- `${event}:${orderId}` — estável por pedido;
- `${event}:${orderId}:${subscription.current_period}` — renovação recorrente no mesmo pedido;
- sem `orderId` (ex.: `checkout_abandonment`): `${event}:${sha256(allowlist).slice(0,32)}` — hash
  estável do payload permitido (reentrega idêntica deduplica).

`createIfAbsent` é insert-first (`create` + catch `E11000`): duplicata responde `200` com
`duplicates` incrementado e **não** reprocessa. No processamento, `claimForProcessing` usa reserva
atômica (`processingAt` com lease de 60s) + `claimToken` único por claim. O worker confere
`ownsClaim(evento, token)` DEPOIS de obter o lock e ANTES de qualquer efeito; `markResult(id,
token, ...)` filtra pelo token e vira no-op (retorna null) se o claim foi tomado/expirado — um
worker antigo nunca sobrescreve o status terminal nem registra log de "processado". "Reprocessar"
usa o mesmo claim e é idempotente (eventos `PROCESSED`/`IGNORED` continuam bloqueados no retry).

## 5. Resolução de plano (catálogo local)

Schema `tb_caktoMappings`:

| Campo | Descrição |
| --- | --- |
| `id` | uuid |
| `externalId` | `product.id` ou `offer.id` da Cakto |
| `kind` | `product` \| `offer` (default `product`) |
| `planCode` | `criador` \| `pro` \| `agencia` (validado contra `tb_plans` ativo e não-`free`) |
| `label` | rótulo opcional |
| `active` | bool (default `true`) |
| timestamps | `createdAt` / `updatedAt` |

Índice único `(kind, externalId)`.

**Mapeamentos padrão dos planos DMGo (20/12/2026):**

No boot (e antes das rotas em cada request), `ensureDefaultCaktoMappings()` insere os
mapeamentos abaixo **uma única vez por banco**, controlado pelo marcador
`cakto-default-mappings-dmgo-v1` em `tb_appMigrations`. Se o admin editar, desativar ou excluir
um mapeamento depois, o boot não recria nem sobrescreve. Cadastramos `offer` **e** `product`
para cada plano porque o payload pode trazer `offer.id` (short id da oferta, ex.: `vfad4pv`) e/ou
`product.id` (UUID do produto exibido no painel da Cakto); na resolução a oferta tem prioridade.

| Plano | Oferta (`offer.id`) | Produto (`product.id`) | Link de checkout |
| --- | --- | --- | --- |
| Criador | `vfad4pv` | `8c521471-a9a0-407e-8a76-d9030530e3d9` | `https://pay.cakto.com.br/vfad4pv_1515405` |
| Pro | `yovsxai` | `1d27bc31-a4c5-401f-9afc-40b2c7dbfc84` | `https://pay.cakto.com.br/yovsxai_1515432` |
| Agência | `xf3pcdd` | `33d7da20-745c-4dcd-8a04-4e1beac5f7bf` | `https://pay.cakto.com.br/xf3pcdd_1515453` |

Os mesmos links são o padrão dos CTAs do front (`FRONT/src/lib/checkout.ts`, sobrescrevíveis por
`VITE_CHECKOUT_CRIADOR/PRO/AGENCIA` em `FRONT/.env` ou `FRONT/.env.production`). O webhook de
produção deve ser cadastrado na Cakto como `https://api.dmgo.com.br/api/v1/payments/webhooks/cakto`.

**Resolução (fail-closed):**

1. Se o pedido tem `offer.id`, procura mapeamento `kind=offer`, `externalId=offer.id`,
   `active=true`.
2. Senão (ou se não houver mapeamento de oferta), procura `kind=product`,
   `externalId=product.id`, `active=true`.
3. Sem mapeamento ativo → `FAILED` com `lastError='unmapped-product'`, `planCode=null`, **nada é
   concedido**, aviso interno ao admin. Após cadastrar/ativar o mapeamento, o admin clica em
   **Reprocessar** no evento.
4. Mapeamento com plano não permitido/inativo → `FAILED (plan-unavailable)`.

Os únicos planos concedíveis pelo webhook são os 3 planos pagos comercializados: **Criador**
(`criador`), **Pro** (`pro`) e **Agência** (`agencia`). O `free` é apenas o sentinela interno de
"sem plano / sem acesso" e nunca é concedido por webhook.

## 6. Processamento e fila

- O webhook registra os eventos (`status=RECEIVED`), enfileira os novos na fila FIFO em memória
  (`CaktoProcessor.enqueueMany`) e responde `200` com `{ received, created, duplicates }`. Em
  lote (Webhook V2), se a persistência falhar no item k, os IDs dos itens anteriores já criados
  são enfileirados antes da resposta `500` (não ficam `RECEIVED` sem processamento).
- Em produção (VPS Oracle Cloud): a fila drena em background (1 evento por vez); no boot há
  `sweep` de eventos `RECEIVED` e a cada 15 minutos outro sweep; o expurgo de retenção roda no
  boot e 1×/dia.
- Em ambiente sem processo contínuo (`VERCEL`/`AWS_LAMBDA_FUNCTION_NAME`): após registrar, o handler aguarda a fila
  drenar por até 5s (para o processamento concluir antes do congelamento), o que cobre o
  processamento e o envio de credenciais aguardado com timeout de até 4s. O que ficar `RECEIVED`
  pode ser processado pelo endpoint admin `POST /api/v1/payments/cakto/process` (botão
  **Processar pendentes**) ou pelo **Reprocessar** do evento. Existe também
  `GET /api/v1/payments/cakto/status` com contadores e configuração (sem segredos).
- O processamento de um evento: claim atômico com `claimToken` → lock por comprador
  (`cakto:email:<email>` em `tb_userLocks`, TTL 15s; se ocupado → `FAILED / user-lock-busy`
  reprocessável, sem efeitos) → `ownsClaim` (se não for dono → no-op, sem efeitos/gravação) →
  resolve ação/plano → aplica efeito no domínio → grava `status` terminal (`PROCESSED` /
  `IGNORED` / `FAILED`) filtrando pelo token, `lastError` (motivo em falhas e ignorados),
  `planCode` (quando resolvido), `processedAt` (nulo em `FAILED`), incrementa `attempts` no claim
  e registra log `[Cakto] ...`/aviso interno (`notifyAdmin`).
- **Concorrência e ordem:** o lock por e-mail serializa ativação/cancelamento/inadimplência/
  revogação do mesmo comprador (inclusive antes de a conta existir), impedindo duas assinaturas
  duplicadas em ativações concorrentes. Cancelamento/inadimplência/revogação que chegam antes do
  provisionamento ficam `FAILED` reprocessáveis (`user-not-found`, `subscription-not-found` ou
  `email-missing`); `GET/POST` de retry, `process` e `sweep` aplicam depois. Ao final de uma
  ativação, o processador consulta eventos de ciclo de vida pendentes (`RECEIVED`/`FAILED`) do
  mesmo e-mail ou pedido (`findPendingLifecycleEventIds`) e devolve `followUpIds`, que a fachada
  reenfileira/processa após a ativação — assim um estorno/cancelamento que chegou antes não deixa
  a conta paga indevidamente.
- **E-mail de validação (auto-provisionamento):** ao criar a conta pendente, o envio do e-mail de
  validação (`sendEmailVerificationEmail`) é aguardado dentro do processamento com timeout curto
  de 4s (`Promise.race`); timeout/erro apenas registra log/status e **não** falha a ativação. Como
  o processamento só conclui `PROCESSED` depois disso, o `whenIdle` do webhook/ambiente sem processo contínuo e o
  `process`/`retry` do admin também aguardam o envio (ou o timeout). A senha só é gerada e
  enviada após `POST /auth/verify-email`.
- **Efeitos no domínio** (reaproveitando `tb_users`, `tb_plans`, `tb_subscriptions`):
  - **Ativação/renovação:** valida plano pago ativo; se o e-mail não tem conta, cria usuário
    `inactive`, `emailVerified=false`, `plan=<plano do mapeamento>`, `manualAccess=false`,
    `accessExpiresAt=null`, `accessExpiredAt=null`, `planExpiryNotifiedFor=null`,
    `planSource='webhook'`, hash de senha inutilizável e token de validação (30 min), envia
    e-mail de validação (`sendEmailVerificationEmail`) e avisa o admin. Ao validar o e-mail, a
    conta é ativada e uma nova senha forte é enviada por e-mail (`sendAccessCredentialsEmail`).
    Cria/atualiza assinatura
    `provider='cakto'`, `planType`, `status='active'`, `currentPeriodStart`/`currentPeriodEnd`,
    `cancelAtPeriodEnd=false`, `lastEventAt=eventAt`. Usuário não-admin recebe `plan`,
    `manualAccess=false`, `accessExpiresAt=null`, `accessExpiredAt=null`,
    `planExpiryNotifiedFor=null`, `planSource='webhook'`, `planUpdatedAt=now`. Se o usuário
    estava sem acesso ativo antes do pagamento (`wasInactive`: Gift vencido, assinatura vencida
    ou conta nova), as automações são desligadas e precisam ser reativadas manualmente; numa
    renovação de quem já estava ativo, as regras permanecem como estão. Admin tem a assinatura
    registrada, mas plano/acesso não mudam.
  - **Cancelamento:** exige conta e assinatura provisionadas (senão `FAILED / user-not-found` ou
    `FAILED / subscription-not-found`, reprocessável); aplica `canceled` + `cancelAtPeriodEnd=true`;
    plano permanece até o vencimento; `planSource/planUpdatedAt` atualizados em não-admin.
  - **Inadimplência:** exige conta e assinatura (senão `FAILED` reprocessável); marca assinatura
    `past_due` sem revogar o plano.
  - **Estorno/chargeback:** admin é preservado (`IGNORED / admin-preserved`, intocado) e
    Gift ativo com `manualAccess=true` é preservado (`IGNORED / manual-access-preserved`); para
    usuário comum sem Gift ativo exige assinatura provisionada (senão
    `FAILED / subscription-not-found`, reprocessável) e então aplica assinatura `canceled`
    (`cancelAtPeriodEnd=false`) + revogação para `free` (sem plano/sem acesso;
    `manualAccess=false`, `accessExpiresAt=null`, `accessExpiredAt=now`,
    `planSource='webhook'`), desligando todas as automações do usuário.
  - **Ordenação:** só com timestamp explícito de ocorrência; `eventTime` mais antigo que
    `lastEventAt` → `IGNORED / stale-event`. Sem ocorrência explícita usa `receivedAt`/agora e não
    aplica stale.
  - **Claim perdido:** `ownsClaim` falso antes dos efeitos → no-op (`claimed:false`); `markResult`
    com token divergente → no-op, sem sobrescrever status de outro worker.

## 7. Admin API (`/api/v1/payments/cakto`)

Todas exigem `authMiddleware` + `requireAdmin` e seguem o envelope `sendData/sendError`.

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/status` | `{ provider, configured, secretCount, webhookPath, webhookUrl, allowBodySecret, toleranceSeconds, retentionDays, counts }` — nunca devolve segredos |
| POST | `/process` | processa eventos `RECEIVED` pendentes (`{ limit?: 1..200 }`) → `{ found, processed }` |
| GET | `/events?status=&event=&q=&limit=&offset=&from=&to=` | lista paginada (`{ items, total, limit, offset, hasMore, retentionDays }`), **sem payload completo** (resumo com email/produto/valor/status/erro/datas) |
| GET | `/events/:id` | evento completo `{ event }` com payload sanitizado |
| POST | `/events/:id/retry` | reprocessa evento `FAILED` ou `RECEIVED` (idempotente, não duplica concessão); `PROCESSED`/`IGNORED` → `409` |
| DELETE | `/events/:id` | remove um log de evento |
| POST | `/events/delete` | exclusão em massa: `{ ids?, all?, olderThanDays?, status?, event?, q?, from?, to? }` (exige ao menos um critério ou `all=true`) |
| GET | `/mappings` | `{ mappings, plans }` — mapeamentos + planos pagos ativos (`criador`, `pro`, `agencia`) para o select |
| POST | `/mappings` | cria/upsert `{ externalId, kind?, label?, planCode }` (valida plano pago ativo) |
| PUT | `/mappings/:id` | edita `{ externalId?, kind?, label?, planCode?, active? }` (conflito de (kind, externalId) → `409`) |
| DELETE | `/mappings/:id` | remove mapeamento |

Códigos: `400` validação (ex.: plano não permitido/`free`), `401` sessão, `403` não-admin, `404`
não encontrado, `409` duplicidade/conflito/evento já processado/em processamento, `503` webhook
sem segredo configurado.

## 8. Painel administrativo (front — `/gestao`, aba “Fila e webhooks”)

A aba exibe, além da fila FIFO:

- **Webhook Cakto:** URL pública (`status.webhookUrl` ou `PUBLIC_API_URL + caminho`), badge
  configurado/sem `CAKTO_WEBHOOK_SECRET` (com aviso para configurar no `.env` — sem exibir
  segredos), fallback body secret, tolerância, retenção, contadores por status e botões
  **Atualizar** e **Processar pendentes**.
- **Mapeamento de produtos/ofertas → planos:** formulário (ID na Cakto, tipo Produto/Oferta,
  rótulo, plano pago — puxado de `GET /mappings`, nunca `free`), lista com toggle ativo/inativo,
  editar e excluir; texto explica que o plano vem do mapeamento local (não do nome/valor pago) e
  que sem mapeamento ativo o evento fica como Falha para revisão.
- **Eventos Cakto:** filtro por status (Recebido/Processado/Falha/Ignorado), busca (pedido,
  e-mail, produto, evento), paginação, linhas com status/evento/pedido/e-mail/produto/valor/plano/
  tentativas/erro/data, botão **Reprocessar** em `FAILED`/`RECEIVED`, **Ver payload** (detalhe
  sanitizado), excluir (com modal de confirmação antes de remover) e atualizar. O estado vazio de
  mapeamentos só aparece depois de `isLoading`; falhas de carregamento mostram erro com “Tentar
  novamente”.

## 9. Segurança e limitações/pendências

- **Fail-closed no mapeamento:** sem mapeamento ativo nada é concedido. O webhook confia no corpo
  autenticado por HMAC/`secret` e no mapeamento local; **não há confirmação do pedido na API da
  Cakto** (diferente do projeto `automatize`, que usa OAuth2 + `orders/{id}`). Como mitigação,
  eventos sem efeito são ignorados e a revogação/renovação depende do evento autenticado. Se for
  necessário confirmar o pedido na API oficial da Cakto, isso deve ser adicionado como etapa
  fail-closed antes de conceder.
- **Fallback `secret` do corpo:** controlável por `CAKTO_ALLOW_BODY_SECRET`; default `true` em
  desenvolvimento e **`false` em `PRODUCTION`**. Quando há headers de assinatura na requisição, o
  HMAC precisa ser válido (não há fallback para o corpo).
- **Sem processo contínuo (ex.: serverless):** o processamento em background não é garantido
  após a resposta; o handler aguarda a fila por até 5s e o admin tem `POST /process`/**Reprocessar**
  para pendências. Não há cron Cakto dedicado; em produção o sweep roda no processo da VPS.
- **Retenção:** o expurgo automático roda no boot e 1×/dia no processo contínuo; fora dele, use
  exclusão em massa (`/events/delete` com `olderThanDays`) ou agende uma chamada admin. `0` desliga
  o expurgo.
- **Sem `simulate`:** não foi implementado endpoint de simulação; para testar localmente use a
  assinatura HMAC/`secret` e um payload de exemplo (`checkout_abandonment` não altera dados, ou um
  `purchase_approved` com produto mapeado).
- Segredos nunca aparecem em logs, respostas de status ou payload persistido.

## 10. Testes

`API/tests/cakto.test.ts` cobre HMAC (válido/inválido/expirado/versão/headers ausentes/múltiplos
segredos), fallback `secret` do corpo (ligado/desligado, sem fallback quando há headers de
assinatura), 503 sem segredo, payload objeto/array V2, allowlist LGPD, classificação/extração de
eventos (incluindo `eventAt` só de campos de ocorrência), chave idempotente e resolução de plano
(oferta > produto, só `criador`/`pro`/`agencia`).

`API/tests/caktoProcessor.test.ts` cobre o núcleo `CaktoProcessorCore` com repositórios/deps em
memória (sem MongoDB real): ativação (criação de conta pendente + assinatura + e-mail de validação aguardado), renovação,
cancelamento, inadimplência, refund/chargeback, Gift ativo preservado, admin preservado, `wasInactive`
(pagamento após vencimento desliga automações; renovação de ativo mantém),
`stale-event` (com e sem timestamp explícito), retry idempotente, claim perdido (no-op sem efeitos
e `markResult` com token errado sem sobrescrita), ausência de mapeamento + retry após mapear,
lock ocupado/concorrência sem duplicar assinatura, timeout/falha de e-mail sem falhar ativação e
reconciliação (`followUpIds`). A persistência real em MongoDB é exercitada apenas pela lógica de
repositório (filtros/índices), coberta por typecheck/build e revisão; os testes de processador
usam injeção de dependências conforme desenhado.

`API/tests/gateway.test.ts` cobre o roteamento e os headers do gateway dev e um teste de
integração com proxy HTTP real em portas efêmeras (encaminhamento `/api`, corpo cru,
`Set-Cookie`, `Authorization`/`Cookie`, redirect `Location` e fallback para o front). Rode com
`npm test` na API.
