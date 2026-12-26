# Disparos em lote (broadcast) — DMGo (API)

Recurso `broadcasts`, disponível nos planos **Pro** e **Agência** (Criador bloqueado por
`requirePlanResource('broadcasts')` com `403 PLAN_RESOURCE_REQUIRED`; admin passa sempre).
O nome público na UI é **“Disparos em lote”** (`/disparos`).

## 1. Regras de produto e limites da Meta

- **Público elegível:** contatos que **já interagiram** com a conta conectada — pessoas com log
  `status = 'SENT'` em `tb_interactionLogs` para aquela conta, deduplicadas por `externalUserId`,
  excluindo a própria conta/`instagramBusinessId`. Ordem FIFO: interação mais antiga primeiro.
- A API oficial da Meta **não expõe a lista completa de seguidores** nem permite DM fria para
  quem nunca interagiu (janela de mensageria/private reply). Por isso o recurso não promete “todos
  os seguidores”: a UI e os endpoints usam o termo **contatos elegíveis** e explicam a limitação.
- **Ritmo (modelo de testes):** lotes de até **100 contatos** a cada **15 minutos**
  (`BROADCAST_BATCH_SIZE` / `BROADCAST_INTERVAL_MINUTES`). O lote 1 é agendado para o instante do
  início; os demais têm `nextRunAt` espaçados pelo intervalo. **Na UI**, esse ritmo é apresentado
  como uma **estimativa de 15 a 30 minutos conforme o fluxo da conta** (não como regra fixa): os
  textos de página, modal, confirmação, cards e features dos planos usam “lotes de até 100” +
  “intervalo estimado de 15 a 30 min”.
- **Consumo de cota:** cada DM efetivamente enviada consome **1 execução** da cota mensal do
  plano (`consumeMonthlyAction`). Admin **não** consome cota. Falha de envio estorna a execução.
  Se a cota acabar, a campanha é pausada com `lastError = 'quota-exhausted'`.
- **Somente uma campanha `SENDING` por conta social** (`409 BROADCAST_ALREADY_RUNNING`).
- **Sem variáveis de nome:** a API não expõe username dos contatos; a mensagem aceita spintax
  (`{Oi|Olá}`) e até 1000 caracteres. `{{nome}}`/`{{username}}` caem em fallback genérico.

## 2. Modelo de dados

- **`tb_broadcasts`** — campanha/rascunho:
  `id, userId, socialAccountId, name, messageText, status (DRAFT|SENDING|PAUSED|COMPLETED|CANCELED),
  batchSize (snapshot, padrão 100), intervalMinutes (snapshot, padrão 15), generation,
  totalRecipients, pendingCount, sentCount, failedCount, skippedCount, nextBatchAt, startedAt,
  lastBatchAt, completedAt, lastError, createdAt, updatedAt`.
- **`tb_broadcastRecipients`** — público congelado no momento da criação do rascunho:
  `id, campaignId, userId, socialAccountId, externalUserId, position (FIFO), status
  (PENDING|PROCESSING|SENT|FAILED|SKIPPED), attempts, lastError, sentAt, claimToken, lockedAt`.
  Índice único `(campaignId, externalUserId)`.
- **`tb_broadcastQueue`** — fila FIFO de **lotes (jobs)** com o mesmo modelo da fila de webhooks:
  `id, campaignId, userId, socialAccountId, batchIndex, generation, recipientIds[], status
  (PENDING|PROCESSING|DONE|FAILED), attempts, maxAttempts, nextRunAt, claimToken, lockedAt,
  lastError, createdAt, updatedAt`.
  Índices: `{status, nextRunAt, batchIndex, createdAt}` e `{campaignId, status}`.

`generation` é incrementada ao iniciar/retomar/pausar/cancelar. Jobs de gerações antigas são
ignorados pelo worker (`campaign-stopped`), impedindo envios duplicados após pausa/retomada.

## 3. Ciclo de vida e endpoints (`/api/v1/broadcasts`)

Todas as rotas (exceto `POST /cron`) exigem `authMiddleware` + `requirePlanResource('broadcasts')`.

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/broadcasts` | lista as campanhas do usuário (mais recentes primeiro, até 100) |
| GET | `/broadcasts/audience?socialAccountId=` | prévia: `{ socialAccountId, total, eligible, limit, source: 'interactions', batchSize, intervalMinutes }` |
| POST | `/broadcasts` | cria rascunho `{ name, socialAccountId, messageText }`, valida nome (2–80), mensagem (1–1000 + spintax) e conta Instagram/Facebook do usuário; congela elegíveis em `tb_broadcastRecipients` (limite `BROADCAST_MAX_RECIPIENTS`, padrão 10.000 → `400 BROADCAST_TOO_MANY_RECIPIENTS`) |
| PUT | `/broadcasts/:id` | edita `name`/`messageText` somente em `DRAFT` (`400 BROADCAST_NOT_DRAFT`) |
| POST | `/broadcasts/:id/start` | inicia (`DRAFT`) ou retoma (`PAUSED`): valida conta ativa, destinatários pendentes e ausência de outra campanha `SENDING` na conta; incrementa `generation`, remove jobs `PENDING` antigos, agenda os lotes FIFO restantes (`batchIndex 1..N`, `nextRunAt = agora + (i-1)*intervalo`), grava `status=SENDING` e `nextBatchAt` |
| POST | `/broadcasts/:id/pause` | pausa `SENDING`: incrementa `generation`, `status=PAUSED`, remove jobs `PENDING`; destinatários `PENDING` permanecem para retomada |
| POST | `/broadcasts/:id/cancel` | cancela `DRAFT`/`PAUSED`: `status=CANCELED`, `completedAt`, `generation++`, remove jobs `PENDING` e marca `PENDING`/`PROCESSING` como `SKIPPED`. Em `SENDING` retorna `409 BROADCAST_PAUSE_BEFORE_CANCEL` |
| DELETE | `/broadcasts/:id` | exclui somente `DRAFT`/`CANCELED` (remove campanha, destinatários e jobs) |
| POST | `/broadcasts/cron` | rota pública com segredo de cron (mesma lógica de `/queue/cron`; em dev sem segredos é aberta). Recupera jobs presos e processa até 5 lotes vencidos |

Erros: `400 BROADCAST_NO_RECIPIENTS`, `409 BROADCAST_ALREADY_RUNNING`,
`409 BROADCAST_STATE_CHANGED`, `404`, `403 PLAN_RESOURCE_REQUIRED`.

## 4. Worker, lote e pausas automáticas

Arquivo: `src/modules/broadcasts/broadcastQueueWorker.ts`.

- `startBroadcastQueueWorker()` inicia o loop em processo (junto de `startQueueWorker()` quando
  `QUEUE_WORKER_ENABLED=true`); `stopBroadcastQueueWorker()` encerra no shutdown. Em produção
  (VPS Oracle Cloud) o loop roda no processo contínuo; fora dele (agendador externo/scripts),
  usar `POST /broadcasts/cron` (os jobs só são elegíveis quando `nextRunAt <= agora`).
- A cada ciclo: `recoverStuckBroadcastJobs()` (a cada 12 ciclos) devolve jobs/destinatários
  `PROCESSING` com `lockedAt` mais antigo que `BROADCAST_LOCK_TIMEOUT_MS`; `claimBroadcastJobs`
  reserva até 10 jobs `PENDING` vencidos em FIFO (`nextRunAt`, `createdAt`, `_id`) com
  `claimToken` e incrementa `attempts`; `processBroadcastJob` processa cada job.
- **Processamento do job:** recarrega campanha/conta/plano; se a geração/status não confere →
  `DONE (campaign-stopped)`. Para cada destinatário `PENDING` do lote, em ordem:
  1. confere novamente `status`/`generation` da campanha (pausa/cancelamento interrompem);
  2. consome 1 execução da cota (usuário comum) — sem cota → `quota-exhausted`;
  3. marca destinatário `PROCESSING` com `claimToken`/`lockedAt`;
  4. renderiza spintax e chama `sendDirectMessage` com `recipient: { id: externalUserId }` em
     `POST /{account.externalId}/messages`;
  5. sucesso → `SENT` + `sentAt`; erro → `FAILED` + `lastError` sanitizado e **estorna** a cota.
  6. `BROADCAST_SEND_DELAY_MS` (padrão 500 ms) entre envios.
- **Pausa automática (`PAUSED` + `lastError`):**
  - `quota-exhausted` — cota mensal esgotada;
  - `token-error` — token inválido (também marca a conta como `needs_reconnect`);
  - `too-many-failures` — 5 falhas consecutivas (ex.: rate limit/bloqueio temporário da Meta);
  - `plan-required` — perdeu o recurso `broadcasts` (assinatura vencida, downgrade etc.);
  - `account-inactive` / `account-not-found` — conta removida/inativa;
  - `batch-failed` — job falhou após `maxAttempts` (retry com backoff de 30s × tentativa).
- Ao fim do job: recalcula contadores (`refreshBroadcastCounts`), define `nextBatchAt` do próximo
  job pendente da geração ou marca `COMPLETED` quando `pendingCount = 0`. Exceções inesperadas
  no job usam retry (`PENDING` + `nextRunAt = agora + 30s × attempts`) até `maxAttempts`.
- Limpeza LGPD: `DELETE /users/me` remove campanhas, destinatários e jobs do usuário.

## 5. Variáveis de ambiente

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `BROADCAST_BATCH_SIZE` | `100` | contatos por lote (1–100) |
| `BROADCAST_INTERVAL_MINUTES` | `15` | intervalo entre lotes em minutos |
| `BROADCAST_SEND_DELAY_MS` | `500` | pausa entre DMs no mesmo lote (0–5000 ms) |
| `BROADCAST_MAX_RECIPIENTS` | `10000` | máximo de destinatários por campanha |
| `BROADCAST_WORKER_IDLE_MS` | `15000` | espera do loop quando não há job vencido |
| `BROADCAST_MAX_ATTEMPTS` | `3` | tentativas por job em erro inesperado |
| `BROADCAST_LOCK_TIMEOUT_MS` | `600000` | tempo para recuperar job/destinatário preso |

## 6. Testes e verificação

- `API/tests/broadcast.test.ts`: divisão em lotes de 100 (250 → 100/100/50), agendamento em
  15 min (0/15/30 min), lote vazio, batchSize inválido e validação de spintax.
- Teste de ponta a ponta local (token simulado `dev-*`): audiência de 3 contatos, criação de
  rascunho, edição, início com `batchSize=2` (job 1 imediato envia 2; job 2 agendado +15 min),
  adiantamento do job 2 → `COMPLETED` com 3 `SENT` em ordem FIFO; cancelar/excluir rascunho;
  plano Criador Gift bloqueado com `403 PLAN_RESOURCE_REQUIRED`; admin com `isAdmin=true`,
  `isGift=false`, `broadcasts=true`, `exportData=true` e `canExport=true`.
