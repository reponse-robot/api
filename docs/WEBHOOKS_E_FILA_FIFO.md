# Webhooks e fila FIFO — Comentou (API)

Este documento cobre os dois fluxos de webhook da API:

1. **Meta (Instagram/Facebook)** → enfileira comentários em `tb_webhookQueue` → worker FIFO
   processa em lotes de 100 e envia resposta pública/DM via Graph API oficial.
2. **Pagamento** → normaliza o evento, registra em `tb_webhookEvents` (idempotência) e aplica
   assinatura/plano.

A fila usa **MongoDB puro** (sem Redis e sem BullMQ). O desenho é o mesmo do documento de
referência `docs/implementa_o_webhook_mongoose_e_fila_fifo.md` na raiz do projeto.

## 1. Webhook da Meta

> Caminho principal (padrão do `../automatize/api`): `/api/v1/social-accounts/webhooks/meta`.
> O alias legado `/api/v1/webhooks/meta` continua respondendo ao mesmo router.

### 1.1 Verificação (`GET /social-accounts/webhooks/meta`)

A Meta envia `hub.mode=subscribe`, `hub.verify_token` e `hub.challenge`. A API compara o token
com `META_WEBHOOK_VERIFY_TOKEN` em tempo constante (`safeEqual`) e responde `200 text/plain` com o
challenge; caso contrário `403`.

### 1.2 Recebimento (`POST /social-accounts/webhooks/meta`)

Arquivo: `src/modules/webhooks/metaWebhookController.ts` + `src/helpers/signature.ts`.

1. **Assinatura**: `x-hub-signature-256` = `sha256=<hmac hex>` calculado com `META_APP_SECRET`
   sobre o **corpo bruto** (`req.rawBody`, capturado no `express.json({ verify })`).
   - Em produção sem `META_APP_SECRET`: `503 Webhook da Meta não configurado.`
   - Em desenvolvimento sem segredo: aceita (facilita testes locais).
   - Assinatura inválida: `401`.
2. **Objeto**: apenas `object: "instagram"` (→ `INSTAGRAM`) e `object: "page"` (→ `FACEBOOK`).
   Outros objetos respondem `200 { received: true, ignored: true }` (a Meta exige 200).
3. **Extração**: percorre `entry[].changes[]`; aceita os campos `comments`, `feed` e `mentions`.
   Cada `entry.id` é o `accountExternalId` (ID da conta profissional/página). O evento precisa
   ter `value.id` ou `value.comment_id`.
4. **Enfileiramento**: `insertMany(..., { ordered: false })` em `tb_webhookQueue` com:
   - `platform`, `accountExternalId`, `externalEventId = "${platform}:${eventId}"`, `payload = value`;
   - `status: 'PENDING'`, `attempts: 0`, `maxAttempts: QUEUE_MAX_ATTEMPTS`, `nextRunAt: now`;
   - `claimToken: null`, `lockedAt: null`, `lastError: null`.
   Erros de duplicidade (`11000`) são ignorados: o índice único global em `externalEventId`
   garante idempotência (a Meta reentrega webhooks), inclusive depois que o item foi concluído
   (`DONE`, retido por 30 dias por TTL).
   Só são enfileirados comentários novos: `verb` ausente ou `add` (remove/edited são ignorados),
   `item` ausente ou `comment`, e menções sem `comment_id` (ex.: menção na legenda) são
   descartadas. Em `feed` (Facebook) o id do comentário vem de `value.comment_id`; em
   `comments` (Instagram), de `value.id`.
5. **Heartbeat**: atualiza `lastWebhookAt` nas contas sociais que casam com `(platform, externalId)`.
6. Responde `200 { received: true, queued: N }`. O processamento é assíncrono.

### 1.3 Fila (`tb_webhookQueue`)

| Campo | Descrição |
| --- | --- |
| `platform` | `INSTAGRAM` \| `FACEBOOK` |
| `accountExternalId` | ID externo da conta/página |
| `externalEventId` | `${platform}:${eventId}` — índice único global (bloqueia reentregas em qualquer status, inclusive `DONE`) |
| `payload` | corpo do comentário/menção |
| `status` | `PENDING` \| `PROCESSING` \| `FAILED` \| `DONE` |
| `attempts` / `maxAttempts` | tentativas realizadas / máximo (padrão 3) |
| `nextRunAt` | quando pode ser reivindicado (backoff em falhas) |
| `claimToken` / `lockedAt` | reserva do worker e instante do lock |
| `lastError` | último erro |
| `expiresAt` | TTL: `FAILED` grava now+7 dias, `DONE` grava now+30 dias; `null` em `PENDING`/`PROCESSING` (índice TTL único `{ expiresAt: 1 }`, `expireAfterSeconds: 0`) |
| `createdAt` / `updatedAt` | auditoria |

### 1.4 Claim em lotes de 100 (`claimBatch`)

1. Busca até `QUEUE_BATCH_SIZE` (100) documentos `status: 'PENDING'` com `nextRunAt <= now`,
   ordenados por `createdAt: 1, _id: 1` (FIFO).
2. Gera um `claimToken = randomUUID()`.
3. `updateMany({ _id: { $in: ids }, status: 'PENDING', nextRunAt: { $lte: now } }, { $set: { status: 'PROCESSING', claimToken, lockedAt: now }, $inc: { attempts: 1 } })`.
   Só quem conseguiu atualizar fica `PROCESSING` com o token — dois workers não processam o
   mesmo item.
4. `find({ claimToken, status: 'PROCESSING' })` ordenado por `createdAt, _id` devolve apenas o
   que este worker reservou.

### 1.5 Processamento (`processQueueBatch`)

Arquivo: `src/modules/queue/queueWorker.ts`.

Para cada item, em ordem FIFO:

0. **Já concluído**: se já existe `tb_interactionLogs` com `status: 'SENT'` para o
   `externalEventId`, o item é apenas encerrado (nada é reenviado nem cobrado).
1. **Conta**: busca `tb_socialAccounts` por `(platform, accountExternalId)` com `isActive: true`.
   Sem conta ativa, lança erro para retry com backoff (o evento pode ter chegado antes de a
   conta ser cadastrada/sincronizada); após `maxAttempts` vira `FAILED`.
2. **Loop guard**: ignora comentários cujo autor tenha `from.id` igual ao `externalId` da conta
   ou ao `metadata.instagramBusinessId` (nunca responde a si mesmo).
3. **Regras**: carrega `tb_automationRules` da conta com `isActive: true` e
   `postExternalId == postId` **ou** `null`. Regra específica do post tem prioridade.
   - `COMMENT_ANY`: sempre casa.
   - `COMMENT_KEYWORD`: casa se o texto do comentário (minúsculo) contém alguma keyword
     (case-insensitive).
4. **Cooldown**: se `cooldownMinutes > 0` e existir `tb_interactionLogs` com
   `automationId`, mesmo `externalUserId`, `status: 'SENT'` dentro da janela, registra
   `SKIPPED_COOLDOWN` e encerra.
5. **Cota mensal**: `getPlanAccess(userId)` → `consumeMonthlyAction(userId, monthlyQuota)`,
   chamada somente depois de todas as leituras (conta, regras, link curto, templates) e antes
   do primeiro envio. Se a cota estourou, registra `SKIPPED_QUOTA` e encerra (os envios para a
   Meta não acontecem). Falha de banco antes do débito cai no retry sem consumir cota.
   Em retry de uma interação que já enviou parte das mensagens (`replySent`/`dmSent` no log), a
   cota não é debitada de novo; se a tentativa falha sem enviar nada, `refundMonthlyAction`
   estorna o débito para o próximo retry cobrar uma única vez.
6. **Mensagens**: escolhe um template de `publicTemplates` (se `PUBLIC_REPLY`/`BOTH`) e/ou
   `dmTemplates` (se `DIRECT_MESSAGE`/`BOTH`), resolve spintax e substitui
   `{{nome}}`, `{{username}}`, `{{link}}`. O `{{link}}` é
   `${SHORT_DOMAIN}/r/${slug}` quando a regra tem `shortLinkId` válido.
7. **Envio** via `providers/metaGraph.ts`:
   - `replyToComment` → Instagram `POST /{commentId}/replies`; Facebook `POST /{commentId}/comments`;
   - `sendDirectMessage` → `POST /{externalId}/messages` com `recipient: { comment_id }` (private reply).
8. **Log**: upsert em `tb_interactionLogs` por `externalEventId` (`SENT` com `replySent`,
   `dmSent`, `rawContext`; ou `FAILED` com `error`).
9. **Health**: se a conta estava com `healthStatus != connected` ou `lastError`, marca como
   `connected` e limpa o erro ao conseguir enviar.
10. **Erro de token**: `isTokenError` (códigos Meta 190/102) marca a conta como
    `needs_reconnect` com `lastError`; o item segue para retry/falha.

**Resultado do ciclo**: `{ claimed, processed, failed }`. Itens processados com sucesso viram
`status: 'DONE'` (com `claimToken`/`lockedAt` limpos e `expiresAt = now + 30 dias`), mantendo o
documento e o índice único por 30 dias (TTL em `expiresAt`) para bloquear reentregas duplicadas
da Meta. Em falha (os updates usam o
`claimToken` do lote, então um worker com lock vencido não altera item já reivindicado por
outro):
- se `attempts >= maxAttempts` → `status: 'FAILED'`, `nextRunAt`/`expiresAt = now + 7 dias`,
  `lastError`;
- senão → volta para `PENDING` com backoff `attempts * 30s`, `lastError` e `expiresAt: null`.
- Em retry, o worker pula as etapas já registradas em `tb_interactionLogs` (`replySent`/`dmSent`),
  evitando reenviar resposta pública quando só a DM falhou.

### 1.6 Recuperação de itens travados (`recoverStuckJobs`)

Itens em `PROCESSING` com `lockedAt` mais antigo que `QUEUE_LOCK_TIMEOUT_MS` (padrão 5 min)
voltam para `PENDING` com `claimToken=null`, `lockedAt=null`. O worker chama a recuperação a
cada 30 ciclos; as rotas admin/cron chamam antes de processar.

### 1.7 Worker, crons e admin

- **Servidor fixo** (não serverless): `startQueueWorker()` inicia o loop contínuo
  (`QUEUE_WORKER_ENABLED=true`). Sem itens, dorme `QUEUE_IDLE_MS` (2s); com itens, dorme
  `QUEUE_CYCLE_MS` (200ms). Encerra no `SIGINT`/`SIGTERM`.
- **Serverless (Vercel)**: o worker não inicia. `vercel.json` agenda
  `GET /api/v1/queue/cron` a cada 5 minutos (`*/5 * * * *`), autenticado por
  `Authorization: Bearer <CRON_SECRET>` (ou `x-webhook-secret`/`secret` no corpo com
  `PAYMENT_WEBHOOK_SECRET`; segredo em query string não é aceito; em dev sem segredos é aberto).
  Cada chamada recupera travados e processa até 5 lotes.
- **Admin**: `GET /api/v1/queue/stats` e `POST /api/v1/queue/run` (`{ batches: 1..10 }`).
  A aba **Fila e webhooks** em `/gestao` usa essas rotas.

### 1.8 Variáveis da fila

| Variável | Padrão | Função |
| --- | --- | --- |
| `QUEUE_BATCH_SIZE` | `100` | itens por lote |
| `QUEUE_IDLE_MS` | `2000` | pausa do worker quando a fila está vazia |
| `QUEUE_CYCLE_MS` | `200` | pausa do worker entre lotes com itens |
| `QUEUE_MAX_ATTEMPTS` | `3` | máximo de tentativas por item |
| `QUEUE_LOCK_TIMEOUT_MS` | `300000` | tempo até considerar um item travado |
| `QUEUE_WORKER_ENABLED` | `true` | liga/desliga o loop em servidor fixo |

## 2. Webhook de pagamento

Rota: `POST /webhooks/payments/:provider` (`paymentWebhookController.ts`).

### 2.1 Autenticação

- Header `x-webhook-secret` ou campo `secret` no corpo, comparados em tempo constante com
  `PAYMENT_WEBHOOK_SECRET`.
- Em produção sem segredo configurado → `503`. Segredo inválido → `401`.
- Em desenvolvimento sem segredo, o endpoint aceita chamadas locais.

### 2.2 Normalização

O adaptador (`caktoAdapter.ts`) converte payloads específicos (ex.: Cakto) ou um payload já
normalizado para o formato canônico:

```json
{
  "eventId": "evt_123",
  "type": "subscription.activated",
  "email": "cliente@exemplo.com",
  "plan": "criador",
  "status": "active",
  "currentPeriodStart": "2026-12-08T00:00:00.000Z",
  "currentPeriodEnd": "2027-01-08T00:00:00.000Z",
  "externalSubscriptionId": "sub_123"
}
```

`plan` aceita `criador` (e legados `basic`/`plus`), `pro`, `agencia` ou plano customizado de
`tb_plans`; `free` não é ativado por webhook. Os IDs de produto da Cakto podem ser mapeados por
`CAKTO_PRODUCT_CRIADOR_ID` (legado `CAKTO_PRODUCT_BASIC_ID`), `CAKTO_PRODUCT_PRO_ID` e
`CAKTO_PRODUCT_AGENCIA_ID`.

### 2.3 Idempotência e aplicação

1. Registra o evento em `tb_webhookEvents` com índice único `(provider, providerEventId)` e faz
   um **claim atômico** (`processingAt` via `findOneAndUpdate` condicionado a `processedAt: null`
   e `processingAt` nulo/antigo > 60s).
   - Se já existe e `processedAt != null` → `{ duplicate: true }`.
   - Se existe, `processedAt == null` e outra entrega está processando → `409` (retry do provedor).
   - Se existe e `processedAt == null` sem claim ativo → reprocessa.
   - Em falha ao aplicar, `processingAt` é liberado e `processedAt` continua nulo para retry.
   - Ordenação: `eventAt` (ou `occurredAt`/`createdAt`/`timestamp` do payload; o adaptador Cakto
   extrai `createdAt`/`created_at`/`paidAt`) mais antigo que o `lastEventAt` da assinatura é
   registrado mas não sobrescreve o estado (`stale: true`).
2. Aplica o efeito conforme o tipo:

| Tipo | Efeito |
| --- | --- |
| `subscription.activated`, `subscription.renewed`, `payment.succeeded` | cria/atualiza assinatura; aplica `plan` normalizado, `manualAccess=false`, `planSource=webhook`, `planUpdatedAt=now` |
| `subscription.canceled` | assinatura `status=canceled`, `cancelAtPeriodEnd=true`; mantém o plano até `currentPeriodEnd` |
| `subscription.expired`, `subscription.revoked`, `payment.refunded`, `payment.chargeback` | revoga para `free` (preserva `manualAccess=true` e admin) |

3. Se o usuário for `type=admin`: a assinatura é registrada, mas o plano/acesso não muda.
4. Se o e-mail não existir em evento de ativação:
   - cria a conta já ativa, verificada, com o plano pago, `planSource=webhook`;
   - senha provisória gerada aleatoriamente por `generatePassword(14)` (`helpers/password.ts`,
     `crypto.randomInt`, maiúscula/minúscula/dígito/símbolo) com hash bcrypt;
   - envia e-mail de credenciais (sem bloquear a resposta); se o envio falhar, registra log
     para o suporte reenviar ou o admin definir senha (`PATCH /users/:userId/password`).
5. Falha ao aplicar deixa `processedAt=null`; uma nova entrega do mesmo `eventId` tenta de novo.
6. `GET /webhooks/payments/events` (admin) lista os últimos eventos para diagnóstico; a aba
   **Fila e webhooks** do painel mostra os 12 mais recentes.

## 3. Como testar localmente

1. Suba o MongoDB e a API (`npm run dev`).
2. Cadastre uma conta social com token `dev-token` (ou `metadata: { mock: true }`) — em
   desenvolvimento os envios são simulados e retornam IDs `sim-reply-*` / `sim-dm-*`. Em
   produção não há simulação: token ilegível/inválido falha explicitamente.
3. Crie uma automação ativa com keyword e templates.
4. Envie um evento para `POST /api/v1/social-accounts/webhooks/meta`:

```json
{
  "object": "instagram",
  "entry": [
    {
      "id": "<externalId da conta>",
      "changes": [
        {
          "field": "comments",
          "value": {
            "id": "comment_1",
            "text": "quero o link",
            "from": { "id": "user_123", "username": "maria" },
            "media": { "id": "post_1" }
          }
        }
      ]
    }
  ]
}
```

5. Acompanhe em `GET /api/v1/queue/stats` (admin) e depois em `GET /api/v1/activity`.
6. Para forçar o processamento em serverless, chame `POST /api/v1/queue/run` como admin.

## 4. Checklist de verificação

- Assinatura inválida retorna 401; sem `META_APP_SECRET` em produção retorna 503.
- Evento repetido (`externalEventId` igual) não duplica na fila.
- Lote de 100 respeita FIFO (mais antigo primeiro) e o `claimToken` impede processamento duplo.
- Item preso em `PROCESSING` além de 5 min volta para `PENDING`.
- Comentário com keyword dispara resposta pública e/ou DM conforme `actionChannel`; spintax e
  `{{link}}` são resolvidos.
- Loop guard ignora comentários da própria conta; cooldown gera `SKIPPED_COOLDOWN`; cota cheia
  gera `SKIPPED_QUOTA`.
- Token inválido (código Meta 190/102) marca a conta como `needs_reconnect`.
- Webhook de pagamento: duplicata responde `duplicate: true`, comprador novo é criado com senha
  aleatória forte enviada por e-mail (não existe senha fixa), admin não é alterado.
