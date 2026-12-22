# Arquitetura da API — DMGo

A API do DMGo é um serviço Node.js + TypeScript com **Express 5**, persistência em
**MongoDB Atlas + Mongoose** e integração oficial com a **Meta Graph API / Webhooks**.
O projeto foi reescrito a partir do esqueleto administrativo do Kalisto (herdado do
`FRONT`/`API` originais), mantendo todo o escopo de gestão e trocando o domínio financeiro
pela automação de comentários → DM.

## 1. Stack e decisões

| Camada | Tecnologia | Observação |
| --- | --- | --- |
| Runtime | Node.js 20+ (ESM) | imports com extensão `.ts` (`tsx` em dev, `tsc` no build) |
| Servidor HTTP | **Express 5** | mantido do projeto original; ver `docs/DECISOES_TECNICAS.md` |
| Banco | MongoDB Atlas + Mongoose 9 | fila FIFO nativa em MongoDB, sem Redis/BullMQ |
| Validação | helpers próprios em `src/helpers/http.ts` | `str`, `optStr`, `num`, `bool`, `isEmail`… |
| Autenticação | JWT (HS256) + `authMiddleware` | estado do usuário relido do banco a cada request |
| Criptografia | Node `crypto` | AES-256-GCM para tokens OAuth; SHA-256 para hashes |
| E-mail | Resend (API) ou SMTP (nodemailer) | fallback de console em desenvolvimento |
| Testes | `node --test` + `tsx` | `tests/helpers.test.ts` |
| Deploy | Vercel (`vercel.json`) | crons para fila e resumo semanal |

## 2. Estrutura de pastas

```
API/
├── src/
│   ├── config/
│   │   ├── env.ts                  variáveis de ambiente tipadas + defaults
│   │   └── cors.ts                 origens oficiais, previews Vercel e CORS_ORIGINS
│   ├── constants/
│   │   └── planAccess.ts           matriz de recursos/cotas/preços (v5), normalização de planos
│   ├── providers/
│   │   ├── mongoose.ts             conexão cacheada (compatível com serverless)
│   │   └── metaGraph.ts            cliente Graph API oficial + modo simulado
│   ├── domains/
│   │   └── schemas/                modelos Mongoose tb_* (users, plans, subscriptions, …)
│   ├── helpers/
│   │   ├── http.ts                 envelope de resposta + coercao/validação + asyncHandler
│   │   ├── crypto.ts               encryptToken/decryptToken, sha256, hashIp, safeEqual
│   │   ├── signature.ts            verificação x-hub-signature-256 da Meta
│   │   ├── spintax.ts              resolveSpintax/renderTemplate/isValidSpintax
│   │   └── email.ts                Resend/SMTP/console + templates DMGo
│   ├── middleware/
│   │   └── auth.middleware.ts      authMiddleware, optionalAuth, requireAdmin
│   ├── modules/
│   │   ├── auth/                   cadastro, login, verificação, recuperação de senha
│   │   ├── users/                  perfil, preferências, privacidade, CRUD admin, migração
│   │   ├── socialAccounts/         contas Instagram/Facebook, tokens, health check
│   │   ├── automations/            regras de comentário → resposta/DM
│   │   ├── shortLinks/             links rastreáveis + redirect + cliques
│   │   ├── activity/               histórico de interações com filtros/paginação
│   │   ├── dashboard/              resumo e analytics para os gráficos
│   │   ├── queue/                  worker FIFO, agendamento e rotas admin/cron
│   │   ├── webhooks/               webhook da Meta e webhooks de pagamento normalizados
│   │   ├── plans/                  getPlanAccess, requirePlanResource, expiração
│   │   ├── catalog/                CRUD de planos/produtos + seed/migração do catálogo
│   │   ├── orders/                 pedidos da loja
│   │   ├── export/                 bundle de exportação e capabilities
│   │   └── notifications/          resumo semanal por e-mail + cron
│   ├── router.ts                   montagem dos routers em /api/v1
│   └── server.ts                   app Express, middlewares globais, boot e worker
├── tests/                          testes unitários dos helpers
├── docs/                           documentação da API
├── vercel.json                     build + crons
├── .env.example                    todas as variáveis
└── tsconfig.json                   TypeScript estrito
```

Regra de dependência: `modules → providers/domains/helpers/constants/config`. Módulos não
importam uns aos outros de forma circular; integrações externas ficam em `providers/`.

## 3. Padrão de resposta

Todas as rotas usam o envelope definido em `helpers/http.ts`:

```json
{ "success": true, "data": { } }
```

```json
{ "success": false, "message": "Mensagem para o usuário", "code": "CODIGO_ESTAVEL", "extra": "…" }
```

- `asyncHandler(fn)` captura rejeições e delega ao `errorHandler` global.
- `errorHandler` trata `SyntaxError` (JSON inválido → 400), duplicidade Mongo (`11000` → 409)
  e erros inesperados (500 sem vazar stack).
- Erros de domínio usam `sendError(res, status, message, code?, extra?)`.

## 4. Ciclo de vida de uma requisição

1. `cors` aplica a lista de origens permitidas (`config/cors.ts`).
2. Antes do parser JSON, o `POST/GET /api/v1/payments/webhooks/cakto` é montado com limiter
   dedicado e `express.raw({ type: () => true, limit: '256kb' })` (corpo cru para o HMAC Cakto).
   Depois, `express.json({ limit: '2mb', verify })` guarda `req.rawBody` para a assinatura da Meta.
3. Middleware de boot (`server.ts`) garante `connectDB()`, `migratePlanCatalog()` e
   `migrateUserTypes()` antes de entrar nas rotas — necessário em serverless.
4. `router.ts` monta os módulos em `/api/v1`:
   `/auth`, `/users`, `/social-accounts`, `/automations`, `/links`, `/activity`, `/dashboard`,
   `/queue`, `/catalog`, `/orders`, `/plan`, `/export`, `/notifications`,
   `/payments/cakto` (admin), `/payments/webhooks/cakto` (webhook Cakto, montado em `server.ts`
   antes do `express.json()`), `/social-accounts/webhooks/meta` e o redirect público `/r/:slug`.
5. Rotas protegidas passam por `authMiddleware` (JWT + releitura do usuário no banco), depois
   `requirePlanResource(...)` quando aplicável e, nas rotas de gestão, `requireAdmin`.
6. Controllers devolvem `sendData`/`sendError`.

## 5. Boot, worker e serverless

`server.ts`:

- Em produção exige `JWT_KEY`; avisa se `FRONT_URL`/`APP_URL` aponta para localhost.
- Sobe o servidor HTTP em `PORT` (padrão `2222`).
- Fora de ambiente serverless (detecção por `VERCEL`/`AWS_LAMBDA_FUNCTION_NAME`), executa no boot:
  - `expireOverdueSubscriptions()` e agenda a cada 24h;
  - `clearExpiredEmailVerificationTokens()`;
  - expurgo dos logs Cakto (`purgeExpiredCaktoEvents` conforme `CAKTO_EVENTS_RETENTION_DAYS`);
  - `CaktoProcessor.sweep()` no boot e a cada 15 min (retoma eventos `RECEIVED`);
  - `startQueueWorker()` (se `QUEUE_WORKER_ENABLED=true`) e `startCommentPoller()` (se
    `COMMENT_POLL_ENABLED=true`), encerrando ambos no `SIGINT`/`SIGTERM`.
- Em serverless o worker não roda: o cron `/api/v1/queue/cron` (a cada 30 minutos no
  `vercel.json`) busca comentários novos via Graph API (fallback do webhook) e processa até 5
  lotes; se o serviço contínuo já estiver rodando na instância, o cron não sobe outra busca e
  responde `skipped: true`. O admin também pode acionar `POST /api/v1/queue/run` ou
  `POST /api/v1/queue/poll`. O webhook Cakto registra e aguarda a fila drenar por até 5s;
  pendências `RECEIVED` podem ser processadas por `POST /api/v1/payments/cakto/process` ou
  `POST /api/v1/payments/cakto/events/:id/retry`.

## 6. Modelo de dados (coleções `tb_*`)

| Coleção | Módulo dono | Resumo |
| --- | --- | --- |
| `tb_users` | users/auth | conta, tipo, status, plano, verificação, preferências |
| `tb_plans` | catalog | catálogo de planos, recursos, cota, limite de contas |
| `tb_subscriptions` | webhooks/plans | assinaturas de gateways de pagamento |
| `tb_caktoEvents` | payments/cakto | log/idempotência do webhook Cakto (payload sanitizado) |
| `tb_caktoMappings` | payments/cakto | mapeamento produto/oferta Cakto → plano pago (`criador`/`pro`/`agencia`) |
| `tb_products` | catalog | serviços da loja |
| `tb_orders` | orders | pedidos da loja |
| `tb_socialAccounts` | socialAccounts | contas conectadas (tokens criptografados) |
| `tb_automationRules` | automations | regras de gatilho e mensagens |
| `tb_shortLinks` | shortLinks | links rastreáveis |
| `tb_linkClicks` | shortLinks | cliques (IP apenas em hash) |
| `tb_interactionLogs` | queue/activity | resultado de cada evento processado |
| `tb_webhookQueue` | webhooks/queue | fila FIFO de eventos da Meta (claim com rodízio justo por usuário/post) |
| `tb_commentPollStates` | queue | linha de base do polling fallback (`activatedAt` por conta, `watermarkAt` por post) |
| `tb_usagePeriods` | plans | consumo mensal de DMs por usuário |
| `tb_notifications` | notifications | idempotência do resumo semanal |

Os schemas usam `id` (uuid) como chave pública e índices únicos apropriados (ex.: usuário por
e-mail, `(platform, externalId)` em contas sociais, `externalEventId` na fila, `(userId, periodKey)`
em uso mensal). Índices únicos parciais evitam conflitos com campos nulos.

## 7. Tratamento de erros e consistência

- **Idempotência**: webhooks de pagamento usam `(provider, providerEventId)`; eventos da Meta usam
  `externalEventId` na fila; logs de interação usam `externalEventId` com upsert.
- **Atomicidade**: cota via `findOneAndUpdate` condicional; claim da fila via `updateMany`
  condicionado a `PENDING` e token único.
- **Cascatas**: excluir conta remove contas sociais, automações, links, cliques, logs, cotas e
  pedidos; excluir conta social remove automações vinculadas; excluir link limpa
  `shortLinkId` das automações e remove cliques.
- **Segredos**: nunca são persistidos em texto puro (tokens OAuth, códigos de verificação,
  senhas) nem devolvidos pela API.

## 8. Testes e verificação

```
npm test         # node --test (helpers)
npm run typecheck
npm run build
```

O `tsconfig.json` usa `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` e
`verbatimModuleSyntax`. Ver `docs/REVISAO_CODIGO.md` na raiz para o fluxo de revisão.
