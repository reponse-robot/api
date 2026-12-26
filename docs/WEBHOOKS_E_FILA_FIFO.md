# Webhooks e fila FIFO — DMGo (API)

Este documento cobre os dois fluxos de webhook da API:

1. **Meta (Instagram/Facebook)** → enfileira comentários em `tb_webhookQueue` → worker FIFO
   processa em lotes de 100 e envia resposta pública/DM via Graph API oficial.
2. **Cakto (pagamento)** → `POST /api/v1/payments/webhooks/cakto` autentica (HMAC sobre o corpo
   cru ou `secret` do corpo), registra em `tb_caktoEvents` (idempotência) e processa
   assinatura/plano pelo mapeamento local (`tb_caktoMappings`). Detalhes completos em
   [`INTEGRACAO_CAKTO.md`](INTEGRACAO_CAKTO.md).

A fila usa **MongoDB puro** (sem Redis e sem BullMQ). O desenho é o mesmo do documento de
referência `docs/implementa_o_webhook_mongoose_e_fila_fifo.md` na raiz do projeto.

## 1. Webhook da Meta

> Caminho único (padrão `<modulo>/webhooks/<provider>`): `/api/v1/social-accounts/webhooks/meta`.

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

### 1.4 Claim em lotes de 100 (`claimBatch`) — rodízio justo por usuário e post

1. Busca um pool de documentos `status: 'PENDING'` com `nextRunAt <= now` em ordem de chegada
   (`createdAt: 1, _id: 1`), limitado a `max(lote * 20, 1000)`.
2. Ordena o lote em **rodízio justo** (`fairScheduling.ts`):
   - usuários entram no rodízio na ordem do item mais antigo;
   - dentro de cada usuário, alterna um item por post (também na ordem do mais antigo);
   - dentro de cada post a ordem continua FIFO (`createdAt`, `_id`).
   Assim um lote grande de um usuário/post não faz os demais esperarem. Os itens levam os
   campos `userId`, `socialAccountId` e `postExternalId` (o webhook preenche a partir de
   `tb_socialAccounts`; o polling já grava direto); itens legados sem `userId` têm a conta
   resolvida no claim.
3. Gera um `claimToken = randomUUID()`.
4. `updateMany({ _id: { $in: ids }, status: 'PENDING', nextRunAt: { $lte: now } }, { $set: { status: 'PROCESSING', claimToken, lockedAt: now }, $inc: { attempts: 1 } })`.
   Só quem conseguiu atualizar fica `PROCESSING` com o token — dois workers não processam o
   mesmo item.
5. `find({ claimToken, status: 'PROCESSING' })` devolve apenas o que este worker reservou,
   reordenado na ordem do rodízio calculada no passo 2.

### 1.4.1 Fallback de polling de comentários (`commentPoller.ts`)

Quando o webhook da Meta não entrega eventos (ex.: app em modo Desenvolvimento), o poller
consulta a Graph API para os posts com automação ativa e enfileira os comentários novos na
mesma `tb_webhookQueue`, com o **mesmo** `externalEventId = "${platform}:${commentId}"` do
webhook. O worker FIFO não muda: regras, cooldown, cota, resposta pública, DM e logs são os
mesmos; webhook e polling são idempotentes entre si.

- **Escopo por usuário e por post**: contas ativas (`INSTAGRAM`/`FACEBOOK`), regras ativas
  `COMMENT_ANY`/`COMMENT_KEYWORD`; posts explícitos da regra + (se houver regra geral)
  posts recentes da conta (`/media` no IG, `/posts` no Facebook). O poller monta uma fila de
  tarefas por usuário e intercala um post de cada usuário a cada rodada.
- **Linha de base** (`tb_commentPollStates`): `activatedAt` por conta (`mediaId: '*'`) e
  `watermarkAt` por post. Só entram comentários com timestamp `>= watermark` e `>= createdAt`
  da regra; o watermark avança para o comentário mais novo lido. Comentários antigos (backlog)
  nunca são respondidos.
- **Filtros**: ignora comentário sem autor, da própria conta (loop guard) e sem regra
  compatível; deduplica por `externalEventId` contra a fila e `tb_interactionLogs` (além do
  índice único); enfileira com `userId`, `socialAccountId`, `postExternalId` e ordena por
  horário do comentário dentro do post.
- **Execução**: loop interno no processo contínuo de produção (VPS Oracle Cloud;
  `COMMENT_POLL_ENABLED=true`, `COMMENT_POLL_INTERVAL_MS` padrão 120s) e endpoint admin
  `POST /api/v1/queue/poll`. A rota `/api/v1/queue/cron` (GET/POST) continua disponível para
  agendador externo/scripts: chama o polling antes de drenar a fila; se o serviço contínuo já
  estiver rodando na instância (`workerRunning`/poller ativo), responde
  `{ skipped: true, reason: 'SERVICE_ALREADY_RUNNING' }` e **não** inicia outra busca. O poller
  tem guarda contra sobreposição (`inFlight`).
- **Limites/erros**: erro por conta/post fica no resumo (`errors`) e em `lastError` do estado,
  sem vazar token; os demais seguem. A Graph API exige `GET` com `access_token` na query e
  respeita rate limits (posts/conta e páginas por rodada são limitados por env).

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

### 1.7 Worker, polling, crons e admin

- **Produção (VPS Oracle Cloud)**: `startQueueWorker()` inicia o loop contínuo
  (`QUEUE_WORKER_ENABLED=true`), `startBroadcastQueueWorker()` inicia os disparos em lote e
  `startCommentPoller()` inicia o polling (`COMMENT_POLL_ENABLED=true`). Sem itens, o worker
  dorme `QUEUE_IDLE_MS` (2s); com itens, dorme `QUEUE_CYCLE_MS` (200ms). Encerra no
  `SIGINT`/`SIGTERM`.
- **Cron externo / agendador**: as rotas `GET/POST /api/v1/queue/cron` seguem disponíveis para
  scripts/agendador externo, autenticadas por `Authorization: Bearer <CRON_SECRET>` (ou
  `x-webhook-secret`/`secret` no corpo com `PAYMENT_WEBHOOK_SECRET` (segredo alternativo apenas
  de rotinas agendadas); segredo em query string não é aceito; em dev sem segredos é aberto).
  Cada chamada faz o polling de comentários, recupera travados e processa até 5 lotes.
  Se o serviço contínuo já estiver rodando na instância, responde
  `{ skipped: true, reason: 'SERVICE_ALREADY_RUNNING' }` e não duplica a busca nem o worker.
- **Admin**: `GET /api/v1/queue/stats`, `POST /api/v1/queue/run` (`{ batches: 1..10 }`) e
  `POST /api/v1/queue/poll` (`{ batches?: 1..10 }`, padrão 5; busca comentários e processa a
  fila mesmo com o serviço contínuo ativo). A aba **Fila e webhooks** em `/gestao` usa essas
  rotas.

### 1.8 Variáveis da fila e do polling

| Variável | Padrão | Função |
| --- | --- | --- |
| `QUEUE_BATCH_SIZE` | `100` | itens por lote |
| `QUEUE_IDLE_MS` | `2000` | pausa do worker quando a fila está vazia |
| `QUEUE_CYCLE_MS` | `200` | pausa do worker entre lotes com itens |
| `QUEUE_MAX_ATTEMPTS` | `3` | máximo de tentativas por item |
| `QUEUE_LOCK_TIMEOUT_MS` | `300000` | tempo até considerar um item travado |
| `QUEUE_WORKER_ENABLED` | `true` | liga/desliga o loop em servidor fixo |
| `COMMENT_POLL_ENABLED` | `true` | liga/desliga o fallback de polling de comentários |
| `COMMENT_POLL_INTERVAL_MS` | `120000` | intervalo do loop de polling em servidor fixo (30s..1h) |
| `COMMENT_POLL_MAX_MEDIA_PER_ACCOUNT` | `25` | máximo de posts consultados por conta/rodada (1..100) |
| `COMMENT_POLL_MAX_PAGES` | `2` | páginas de 50 comentários por post (1..10) |

## 2. Webhook Cakto (`/api/v1/payments/webhooks/cakto`)

Rota canônica: `POST /api/v1/payments/webhooks/cakto` (módulo `payments`), montada em
`server.ts` **antes** do `express.json()` com `express.raw({ type: () => true, limit: '256kb' })`
e limiter dedicado (1000 req/min). `GET` no mesmo caminho devolve health/diagnóstico sem segredos.

- **Autenticação fail-closed:** sem `CAKTO_WEBHOOK_SECRET` → `503`; HMAC-SHA256
  `X-Cakto-Signature: v1=<hex>` sobre `${X-Cakto-Timestamp}.${corpoCru}` (tolerância
  `CAKTO_WEBHOOK_TOLERANCE_SECONDS`, default 300, faixa 30–900; timestamp ausente/fora → `401`),
  com fallback opcional pelo `secret` do corpo somente sem headers de assinatura
  (`CAKTO_ALLOW_BODY_SECRET`, default `true` em dev e `false` em `PRODUCTION`), comparação em
  tempo constante e segredo nunca logado/persistido. Com headers presentes o HMAC precisa ser
  válido (sem fallback). Processamento com lock por e-mail e `claimToken` (ver
  `INTEGRACAO_CAKTO.md`).
- **Payload:** `{ event, data, secret? }`; `data` pode ser objeto ou array (Webhook V2 → 1 evento
  por pedido). Allowlist sanitizada em `tb_caktoEvents.payload` (sem segredo, documento, telefone,
  endereço ou cartão). Idempotência por `providerEventKey` derivada (ex.: `event:orderId` ou
  `event:orderId:current_period`).
- **Plano:** sempre do mapeamento local `tb_caktoMappings` (`offer.id` > `product.id`; apenas
  `criador`, `pro`, `agencia`). Sem mapeamento ativo → `FAILED (unmapped-product)`, nada concedido.
- **Processamento:** o webhook registra (`RECEIVED`) e responde `200 { received, created, duplicates }`;
  a fila FIFO em memória processa em background (sweep no boot e a cada 15 min no processo contínuo).
  Em ambiente sem processo contínuo o handler aguarda a fila por até 5s e o admin pode usar
  `POST /api/v1/payments/cakto/process` ou `POST /api/v1/payments/cakto/events/:id/retry`.
- **Efeitos:** ativação/renovação aplica o plano e limpa o estado de Gift/vencimento (comprador
  sem conta é criado pendente com e-mail de validação; ao validar o e-mail recebe a senha forte
  por e-mail), sem religar automações de quem estava sem acesso; cancelamento mantém o plano até
  o fim do período (`cancelAtPeriodEnd=true`); inadimplência marca `past_due` sem revogar;
  refund/chargeback volta para `free` com `accessExpiredAt=now` e desliga as automações,
  preservando Gift ativo (`manualAccess=true`); admin nunca é alterado; eventos mais antigos que
  `lastEventAt` são ignorados (`stale-event`).
- **Admin:** `GET /payments/cakto/events` (paginado, sem payload), `GET /payments/cakto/events/:id`,
  `POST /payments/cakto/events/:id/retry`, `DELETE /payments/cakto/events/:id`,
  `POST /payments/cakto/events/delete`, CRUD `/payments/cakto/mappings`, `GET /payments/cakto/status`
  e `POST /payments/cakto/process`. A aba **Fila e webhooks** do painel usa essas rotas.

Contrato completo, HMAC, allowlist, eventos e limitações: [`INTEGRACAO_CAKTO.md`](INTEGRACAO_CAKTO.md).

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
6. Para forçar o processamento manualmente, chame `POST /api/v1/queue/run` como admin.

## 4. Checklist de verificação

- Assinatura inválida retorna 401; sem `META_APP_SECRET` em produção retorna 503.
- Evento repetido (`externalEventId` igual) não duplica na fila.
- Lote de 100 respeita FIFO justo (rodízio por usuário e por post, FIFO dentro de cada post) e o `claimToken` impede processamento duplo.
- Item preso em `PROCESSING` além de 5 min volta para `PENDING`.
- Comentário com keyword dispara resposta pública e/ou DM conforme `actionChannel`; spintax e
  `{{link}}` são resolvidos.
- Loop guard ignora comentários da própria conta; cooldown gera `SKIPPED_COOLDOWN`; cota cheia
  gera `SKIPPED_QUOTA`.
- Token inválido (código Meta 190/102) marca a conta como `needs_reconnect`.
- Webhook Cakto: sem `CAKTO_WEBHOOK_SECRET` responde 503; assinatura inválida/timestamp expirado
  responde 401; duplicata não reprocessa; produto/oferta sem mapeamento fica `FAILED`
  (`unmapped-product`) sem conceder; comprador novo é criado com senha aleatória forte enviada
  por e-mail; admin não é alterado; reprocessar não duplica concessão.
