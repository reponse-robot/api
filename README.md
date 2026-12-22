# DMGo — API

> **Comentou, chegou na DM.** Automação de comentários → DM para criadores e infoprodutores no
> Instagram e Facebook, com fila FIFO em MongoDB, cotas mensais de execuções, 3 planos pagos
> (Criador, Pro e Agência — sem plano gratuito), links rastreáveis, painel administrativo e
> APIs oficiais da Meta.

Stack: **Node.js + TypeScript + Express 5 + MongoDB (Mongoose)**. Sem Redis/BullMQ.

## Como rodar

```bash
npm install
cp .env.example .env   # ajuste MONGO_URI, JWT_KEY etc.
npm run dev            # tsx watch em http://localhost:2222
npm run dev:gateway    # opcional: gateway same-site em GATEWAY_PORT (exemplo 3000) p/ túnel/OAuth dev
```

Scripts:

| Script | O que faz |
| --- | --- |
| `npm run dev` | servidor em modo watch |
| `npm run typecheck` | `tsc --noEmit` (TypeScript estrito) |
| `npm run build` | compila para `dist/` |
| `npm start` | executa `dist/server.js` |
| `npm test` | testes dos helpers, OAuth Meta, Cakto (HMAC/payload/allowlist/mapeamento/idempotência) e gateway dev (`node --test`) |
| `npm run dev:gateway` | sobe o gateway local de desenvolvimento (same-site) em `GATEWAY_PORT` |

Exemplo mínimo de `.env` local:

```env
ENVIRONMENT=DEVELOP
PORT=2222
JWT_KEY=dev-secret
MONGO_URI=mongodb://127.0.0.1:27017/dmgo
FRONT_URL=http://localhost:5173
# PUBLIC_API_URL=https://xxxx.trycloudflare.com (túnel cloudflared em dev)
META_GRAPH_ENABLED=false
```

Sem provedor de e-mail configurado, os links de confirmação/recuperação aparecem no console e
em campos `dev*` da resposta. Com `META_GRAPH_ENABLED=false` ou token `dev-…`, os envios são
simulados e toda a fila pode ser testada localmente.

## Rotas principais (`/api/v1`)

- `/auth` — login, verificação de e-mail (contas pendentes/legadas), senha (cadastro público desativado: `403 REGISTRATION_DISABLED`; contas criadas pelo admin ou webhook Cakto)
- `/users` — perfil, preferências, privacidade, LGPD e administração de usuários (senha manual
  ou gerada aleatoriamente com envio de credenciais por e-mail; recuperação de senha por token
  de uso único apagado ao trocar a senha)
- `/social-accounts` — contas Instagram/Facebook conectadas (OAuth oficial da Meta em
  `/social-accounts/oauth/*` + conexão manual com token)
- `/automations` — regras de comentário → resposta/DM (spintax, cooldown, link, duplicar)
- `/links` e `/r/:slug` — links curtos e rastreamento de cliques
- `/activity` — histórico de interações (recurso `automations`)
- `/dashboard` — resumo e relatórios avançados (`analytics` no Pro/Agência)
- `/queue` — estatísticas/execução da fila FIFO de comentários (admin e cron)
- `/broadcasts` — disparos em lote para contatos elegíveis (Pro/Agência; fila FIFO própria, lotes de 100 a cada 15 min) e `/broadcasts/cron` para agendador externo
- `/catalog`, `/orders` — catálogo de 3 planos pagos (máx. 3 ativos; sem plano gratuito), loja de serviços e pedidos
- `/plan` — acesso efetivo (recursos, cota de execuções, alertas 70/90/100), expiração de assinaturas
- `/export` — capabilities e exportação completa (`exportData`)
- `/notifications` — resumo semanal + cron
- `/social-accounts/webhooks/meta` — webhook oficial da Meta (comentários → fila FIFO)
- `/payments/webhooks/cakto` — webhook Cakto (HMAC/secret, corpo cru; ver `docs/INTEGRACAO_CAKTO.md`)
- `/payments/cakto` — admin: status, eventos (listar/detalhe/reprocessar/excluir), mapeamentos produto/oferta → plano (Criador/Pro/Agência)

Detalhes em [`docs/API_REFERENCE.md`](docs/API_REFERENCE.md).

## Documentação

| Documento | Conteúdo |
| --- | --- |
| [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md) | camadas, pastas, ciclo de request, modelo de dados |
| [`docs/API_REFERENCE.md`](docs/API_REFERENCE.md) | todas as rotas, payloads e códigos |
| [`docs/ADMINISTRACAO.md`](docs/ADMINISTRACAO.md) | escopo administrativo completo (planos, recursos, usuários, webhooks) |
| [`docs/PLANOS_E_COTAS.md`](docs/PLANOS_E_COTAS.md) | matriz v9 (3 planos pagos com preços de validação, sem Free comercial), `PlanAccess` (inclui Gift), cota mensal atômica, alertas, expiração |
| [`docs/DISPAROS_EM_LOTE.md`](docs/DISPAROS_EM_LOTE.md) | disparos em lote: público elegível, fila FIFO em lotes de 100 a cada 15 min, worker/cron, pausa automática, limites e endpoints |
| [`docs/WEBHOOKS_E_FILA_FIFO.md`](docs/WEBHOOKS_E_FILA_FIFO.md) | webhook da Meta, fila FIFO (lotes de 100, `claimToken`), webhook de pagamento |
| [`docs/META_GRAPH.md`](docs/META_GRAPH.md) | Graph API oficial, criptografia de tokens, modo simulado |
| [`docs/META_OAUTH.md`](docs/META_OAUTH.md) | OAuth oficial multi-usuário da Meta: app no Meta for Developers, `config_id`, callback, sessão temporária, rotas e segurança |
| [`docs/AMBIENTE_E_CONFIGURACAO.md`](docs/AMBIENTE_E_CONFIGURACAO.md) | todas as variáveis de ambiente, gateway/túnel dev e checklist de produção |
| [`docs/INTEGRACAO_CAKTO.md`](docs/INTEGRACAO_CAKTO.md) | webhook Cakto, HMAC, allowlist, mapeamento de 3 planos, admin API e limitações |
| [`docs/SEGURANCA_E_PRIVACIDADE.md`](docs/SEGURANCA_E_PRIVACIDADE.md) | auth, criptografia, LGPD, validação |

Regras de projeto e decisões transversais ficam em [`../docs/`](../docs/).

## Arquitetura em uma olhada

```
src/
├── config/        env + CORS
├── constants/     matriz de planos/recursos/cotas (v5)
├── providers/     mongoose (conexão) + metaGraph (Graph API oficial)
├── domains/schemas/  modelos tb_* (users, plans, subscriptions, fila, links, logs…)
├── helpers/       envelope HTTP, crypto (AES-256-GCM), assinatura Meta, spintax, e-mail
├── middleware/    authMiddleware, optionalAuth, requireAdmin
├── modules/       auth, users, socialAccounts, automations, shortLinks, activity,
│                  dashboard, queue, webhooks, plans, catalog, orders, export, notifications
├── router.ts      montagem de /api/v1
└── server.ts      app, migrações no boot, worker, crons
```

## Fila FIFO, polling e deploy

A API roda em produção em uma VPS na Oracle Cloud (Ubuntu + nginx) com processo Node contínuo;
o front é publicado na Vercel separadamente.

- No processo contínuo, `startQueueWorker()` processa lotes de 100 em ordem FIFO justa
  (rodízio por usuário e por post) com `claimToken`, recupera itens travados e aplica backoff.
- `startCommentPoller()` busca comentários novos via Graph API a cada `COMMENT_POLL_INTERVAL_MS`
  (padrão 120s) como fallback enquanto o webhook da Meta não entrega eventos, enfileirando na
  mesma `tb_webhookQueue`.
- As rotas `/api/v1/queue/cron` (GET/POST) continuam disponíveis para agendador externo/scripts e
  não duplicam a busca quando o serviço contínuo já está rodando na instância. O admin também pode
  chamar `POST /api/v1/queue/run` e `POST /api/v1/queue/poll` pela aba **Fila e webhooks**.

## Testes

```bash
npm test
npm run typecheck
npm run build
```

Cobertura atual: helpers de plano (normalização de legado `plus`/`basic` → `criador`), spintax e
utilitários em `tests/helpers.test.ts`; OAuth da Meta em `tests/oauth.test.ts`; Cakto (HMAC válido/
inválido/expirado/múltiplos segredos, fallback body secret, 503 sem segredo, payload objeto/array V2,
allowlist LGPD, classificação/extração de eventos, chave idempotente, resolução de plano oferta >
produto só com 3 pagos) em `tests/cakto.test.ts`; gateway dev em `tests/gateway.test.ts`; polling de comentários e rodízio justo da fila em
`tests/commentPoll.test.ts`.
O fluxo de revisão está em `../docs/REVISAO_CODIGO.md`.

## OAuth da Meta (resumo)

- Sem `META_APP_ID` + `META_APP_SECRET` + redirect URI válido (HTTPS em produção; HTTP localhost
  só em dev), a conexão automática fica indisponível (`503 META_OAUTH_NOT_CONFIGURED`; o front
  desabilita o botão) e o modo manual “Conexão manual (avançado)” continua funcionando.
- Com `META_LOGIN_CONFIG_ID` (Login for Business) o diálogo usa `config_id`; sem ele, usa
  `META_OAUTH_SCOPES` (fallback documentado em `.env.example`).
- `PUBLIC_API_URL` é a base pública HTTPS da API (sem barra final; em dev, a URL HTTPS do túnel
  cloudflared). O `META_OAUTH_REDIRECT_URI` padrão é
  `PUBLIC_API_URL + /api/v1/social-accounts/oauth/callback`; em dev sem `PUBLIC_API_URL`,
  `http://localhost:2222/api/v1/social-accounts/oauth/callback`. Em `PRODUCTION`, sem
  `META_OAUTH_REDIRECT_URI` e sem `PUBLIC_API_URL`, o redirect fica vazio e o OAuth fica
  desabilitado (nunca cai em localhost).
- O webhook da Meta é `PUBLIC_API_URL + /api/v1/social-accounts/webhooks/meta` (rota única), com
  `META_WEBHOOK_VERIFY_TOKEN`.
- Em dev, o túnel expõe SOMENTE a API/gateway: `npm run dev:gateway` (porta configurável
  `GATEWAY_PORT`, exemplo 3000; não altera a porta `2222` da API) + `npx cloudflared tunnel --url
  http://localhost:<GATEWAY_PORT>`. O front fica em `http://localhost:5173` (ou aberto pela URL do
  túnel para OAuth same-site). Detalhes e limitação do cookie `SameSite=Lax` em
  `docs/AMBIENTE_E_CONFIGURACAO.md` e `docs/META_OAUTH.md`.
- O `start` grava cookie `HttpOnly; SameSite=Lax` com o nonce do state; o callback exige state +
  cookie e sempre apaga o cookie. O front usa `credentials: 'include'` e o CORS da API
  `credentials: true`. O `complete` usa lock por usuário (`tb_userLocks`) e rollback atômico
  (resposta `{ connected, updated }`, sem `skipped`).
- Passo a passo completo em [`docs/META_OAUTH.md`](docs/META_OAUTH.md).

## Cakto (resumo)

- Webhook `POST /api/v1/payments/webhooks/cakto` com corpo cru, limiter dedicado e HMAC
  `X-Cakto-Signature` (ou fallback `secret` do corpo). Sem `CAKTO_WEBHOOK_SECRET` → `503`.
- Plano concedido vem do mapeamento local `tb_caktoMappings` (oferta > produto; somente
  `criador`, `pro`, `agencia`). Sem mapeamento ativo → `FAILED (unmapped-product)`.
- No boot, `ensureDefaultCaktoMappings()` insere uma única vez (marcador em `tb_appMigrations`)
  os 6 mapeamentos padrão dos 3 planos DMGo (oferta + produto de cada): Criador
  `vfad4pv` / `8c521471-a9a0-407e-8a76-d9030530e3d9`, Pro `yovsxai` /
  `1d27bc31-a4c5-401f-9afc-40b2c7dbfc84`, Agência `xf3pcdd` /
  `33d7da20-745c-4dcd-8a04-4e1beac5f7bf`. Se o admin editar/desativar/excluir, o boot não recria.
- Admin em `/api/v1/payments/cakto`: status, eventos (listar/detalhe/reprocessar/excluir) e
  mapeamentos. Documentação completa em [`docs/INTEGRACAO_CAKTO.md`](docs/INTEGRACAO_CAKTO.md).
- Produção: modelo em `.env.production.example` (`PUBLIC_API_URL=https://api.dmgo.com.br`,
  `FRONT_URL=https://app.dmgo.com.br`, `SHORT_DOMAIN=https://api.dmgo.com.br`,
  `MONGO_ENVIRONMENT=dmgo_prod`, webhook Cakto
  `https://api.dmgo.com.br/api/v1/payments/webhooks/cakto`).
