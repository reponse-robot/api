# Ambiente e configuração — DMGo API

Todas as variáveis são lidas em `src/config/env.ts` (`dotenv`) e documentadas em `.env.example`.
Variáveis ausentes assumem defaults seguros para desenvolvimento; em produção algumas são
obrigatórias.

## 1. Servidor e autenticação

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `ENVIRONMENT` | `DEVELOP` | `PRODUCTION` ativa exigências de produção |
| `PORT` | `2222` | porta HTTP real da API |
| `TRUST_PROXY` | `1` | saltos de proxy confiados por `req.ip` (rate limit). `1` para um proxy reverso (nginx); `0` desliga; ou número de saltos |
| `PUBLIC_API_URL` | — | base pública HTTPS da API, **sem barra final**. Em produção ex.: `https://api.dmgo.com.br`. Em dev com túnel cloudflared, a URL HTTPS gerada (ex.: `https://xxxx.trycloudflare.com`). Deriva o redirect OAuth padrão (`/api/v1/social-accounts/oauth/callback`), a URL do webhook Meta, a URL exibida do webhook Cakto e `SHORT_DOMAIN`. |
| `JWT_KEY` | — | segredo do JWT (e do `state` OAuth); **obrigatório em produção** (erro no boot se ausente). Use um valor persistente no `.env` — não há segredo aleatório por processo. |
| `JWT_EXPIRES_IN` | `7d` | validade do token |
| `FRONT_URL` / `APP_URL` | `http://localhost:5173` | URL pública do front usada em e-mails e CORS; `FRONT_URL` tem prioridade |
| `CORS_ORIGINS` | — | origens extras permitidas, separadas por vírgula |

CORS (`src/config/cors.ts`): em produção, libera `https://app.dmgo.com.br`,
`https://dmgo.com.br`, `https://www.dmgo.com.br`, `https://dmgo-front.vercel.app`,
previews `https://dmgo-*.vercel.app` e `CORS_ORIGINS` (origens `localhost` são filtradas de
`CORS_ORIGINS` em produção). Em desenvolvimento, qualquer origem é aceita.

### 1.1 Desenvolvimento com túnel (cloudflared) — somente API + gateway same-site

O front **não** é exposto no túnel. A porta `3000` **não** é a porta da API: é o exemplo de
`GATEWAY_PORT` para um gateway local opcional de desenvolvimento (`API/scripts/dev-gateway.mjs`,
`npm run dev:gateway`), que faz o túnel e a API/front parecerem o mesmo site.

1. `npm run dev` na **API** (porta `PORT`, padrão `2222`) e no **FRONT** (Vite em `5173`, proxy
   `/api → http://localhost:2222`).
2. `npm run dev:gateway` na **API** — gateway em `http://localhost:<GATEWAY_PORT>` (exemplo
   `3000`, configurável por `GATEWAY_PORT`). Encaminha `/api*` para `API_TARGET` (default
   `http://localhost:2222`) e os demais paths para `FRONT_TARGET` (default
   `http://localhost:5173`), preservando headers (cookie, authorization, `set-cookie`,
   `x-forwarded-*`), query, método, corpo cru, status, redirects `Location` e WebSocket/HMR.
3. `npx cloudflared tunnel --url http://localhost:<GATEWAY_PORT>` gera a URL HTTPS
   `https://<algo>.trycloudflare.com`.
4. No `.env` da API: `PUBLIC_API_URL=https://<algo>.trycloudflare.com` (sem barra final). O
   redirect OAuth derivado é `${PUBLIC_API_URL}/api/v1/social-accounts/oauth/callback`; os webhooks
   são `${PUBLIC_API_URL}/api/v1/social-accounts/webhooks/meta` (Meta) e
   `${PUBLIC_API_URL}/api/v1/payments/webhooks/cakto` (Cakto). `FRONT_URL` local padrão continua
   `http://localhost:5173`.
5. Para testar OAuth pelo túnel, abra o front pela própria URL do túnel
   (`https://<algo>.trycloudflare.com`): front e API ficam no mesmo origin e o cookie
   `HttpOnly; SameSite=Lax` do nonce OAuth funciona (defina `FRONT_URL=https://<algo>.trycloudflare.com`
   nesse teste se quiser que o callback volte ao mesmo origin). Com o front em
   `localhost:5173` e a API no túnel, eles são cross-site e o cookie `SameSite=Lax` não cruza o
   fluxo — limitação de dev, sem enfraquecer o cookie de produção. Webhooks não dependem de cookie.

Persistência em dev: `JWT_KEY` vem do `.env` (persistente) e assina o `state` OAuth; sem
`TOKEN_ENCRYPTION_KEY`, a chave AES-256-GCM dos tokens é derivada de `JWT_KEY` (trocar `JWT_KEY`
invalida `state`/tokens derivados). Sessão do usuário = JWT no `localStorage` (`dmgo.auth`) +
usuário no MongoDB; sessão OAuth pendente em `tb_oauthSessions` (TTL, tokens criptografados);
contas/tokens em `tb_socialAccounts`; eventos/mapeamentos Cakto em
`tb_caktoEvents`/`tb_caktoMappings`. Reiniciar gateway/API ou mudar a URL efêmera do
`trycloudflare` não perde dados no banco — só o cookie/`localStorage` daquele origin muda (abra a
nova URL e faça login novamente; a sessão OAuth pendente continua válida até o TTL).

## 2. Banco de dados

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `MONGO_URI` | — | URI completa MongoDB/Atlas (ex.: `mongodb://127.0.0.1:27017/dmgo`); se ausente, usa o formato abaixo |
| `MONGO_USER` / `MONGO_PASSWORD` / `MONGO_URL` | — | alternativa no formato Atlas (`mongodb+srv://user:pass@url/banco`) |
| `MONGO_ENVIRONMENT` | `comentou` | nome do banco no formato Atlas |

A conexão em `providers/mongoose.ts` é cacheada no processo.
No boot e a cada invocação, `migratePlanCatalog()`, `migrateUserTypes()` e
`ensureDefaultCaktoMappings()` são executados antes das rotas (o seed de mapeamentos Cakto é
idempotente e roda uma única vez por banco, via marcador em `tb_appMigrations`).

## 3. Meta (Instagram/Facebook)

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `META_APP_ID` | — | App ID do app da Meta; **obrigatório para habilitar o OAuth** (sem ele o botão automático fica indisponível e só a conexão manual funciona) |
| `META_APP_SECRET` | — | App Secret para validar `x-hub-signature-256` e trocar o `code` OAuth no servidor; **obrigatório em produção** (sem ele o webhook responde 503) e para o OAuth |
| `META_LOGIN_CONFIG_ID` | — | Configuration ID do Facebook Login for Business / Unified Login. Quando definido, o diálogo usa `config_id` e ignora `META_OAUTH_SCOPES`. Sem ele, o OAuth usa os escopos de fallback |
| `META_OAUTH_REDIRECT_URI` | `PUBLIC_API_URL` + `/api/v1/social-accounts/oauth/callback`; em dev, se `PUBLIC_API_URL` faltar, `http://localhost:<PORT>/api/v1/social-accounts/oauth/callback`; em `PRODUCTION` fica **vazio** se `META_OAUTH_REDIRECT_URI`/`PUBLIC_API_URL` não existirem | URL de callback do OAuth (**não é o webhook**); precisa ser **idêntica** à cadastrada no app da Meta e **HTTPS em produção** (HTTP só em localhost/127.0.0.1 em dev). Em produção defina explicitamente (ex.: `https://api.dmgo.com.br/api/v1/social-accounts/oauth/callback`); sem redirect válido o OAuth fica desabilitado e nunca é gerada URL com localhost. |
| `META_OAUTH_SCOPES` | `pages_show_list,pages_read_engagement,pages_manage_engagement,pages_messaging,instagram_basic,instagram_manage_comments,instagram_manage_messages,business_management` | escopos usados quando não há `META_LOGIN_CONFIG_ID` |
| `META_OAUTH_STATE_TTL_MS` | `600000` (10 min) | validade do `state` assinado do OAuth (HMAC-SHA256) |
| `META_OAUTH_SESSION_TTL_MS` | `900000` (15 min) | validade da sessão temporária de seleção de contas (`tb_oauthSessions`, índice TTL) |
| `META_WEBHOOK_VERIFY_TOKEN` | — | token de verificação do webhook (`hub.verify_token`), igual ao cadastrado no painel da Meta |
| `META_GRAPH_VERSION` | `v21.0` | versão da Graph API e do diálogo OAuth |
| `META_GRAPH_BASE_URL` | `https://graph.facebook.com` | base da Graph API |
| `META_GRAPH_ENABLED` | `true` | `false` força envios simulados apenas em desenvolvimento; em produção é erro explícito |
| `TOKEN_ENCRYPTION_KEY` | derivada em dev | 64 hex ou base64 de 32 bytes para AES-256-GCM (tokens das contas e das sessões OAuth); em dev é derivada de `JWT_KEY`; **obrigatória em produção** no primeiro uso |

**URLs da Meta** — todas derivam de `PUBLIC_API_URL` (sem aliases):

| Uso | Caminho na API | Exemplo com `PUBLIC_API_URL=https://api.dmgo.com.br` |
| --- | --- | --- |
| Callback OAuth | `/api/v1/social-accounts/oauth/callback` | `https://api.dmgo.com.br/api/v1/social-accounts/oauth/callback` |
| Webhook Meta | `/api/v1/social-accounts/webhooks/meta` | `https://api.dmgo.com.br/api/v1/social-accounts/webhooks/meta` |
| Webhook Cakto | `/api/v1/payments/webhooks/cakto` | `https://api.dmgo.com.br/api/v1/payments/webhooks/cakto` |

OAuth oficial da Meta: passo a passo do app (casos de uso, `config_id`, redirect URI, webhook,
App Review) em [`META_OAUTH.md`](META_OAUTH.md). `GET /api/v1/social-accounts/oauth/status`
informa `{ enabled, hasConfigId, missing }` sem expor segredos — o OAuth só fica habilitado com
`META_APP_ID`, `META_APP_SECRET`, `META_OAUTH_REDIRECT_URI`/`PUBLIC_API_URL` formando um redirect
**HTTPS válido em produção** (HTTP localhost apenas em dev) e `META_LOGIN_CONFIG_ID` ou
`META_OAUTH_SCOPES`. Sem isso, o front desabilita “Conectar com Instagram/Facebook” e a
“Conexão manual (avançado)” continua funcionando; `POST /oauth/start` responde `503
META_OAUTH_NOT_CONFIGURED`. O `start` grava um cookie `HttpOnly` de nonce do state (o front
usa `credentials: 'include'` e o CORS da API usa `credentials: true` com o callback de origem
existente) e o callback exige state + cookie. Considere também `JWT_KEY` exclusivo por
ambiente: ele assina o state. O lock de contas usa a coleção `tb_userLocks` (TTL de 15s, sem
variável de ambiente).

Gerar chave: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

## 4. Fila FIFO, crons e gateway dev

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `QUEUE_BATCH_SIZE` | `100` | itens por lote |
| `QUEUE_IDLE_MS` | `2000` | pausa do worker com fila vazia |
| `QUEUE_CYCLE_MS` | `200` | pausa entre lotes com itens |
| `QUEUE_MAX_ATTEMPTS` | `3` | tentativas por item |
| `QUEUE_LOCK_TIMEOUT_MS` | `300000` | tempo para considerar item travado |
| `QUEUE_WORKER_ENABLED` | `true` | liga o worker contínuo em servidor fixo (fila de comentários, polling fallback e fila de disparos em lote) |
| `COMMENT_POLL_ENABLED` | `true` | liga o fallback de polling de comentários via Graph API (usado enquanto o webhook da Meta não entrega eventos) |
| `COMMENT_POLL_INTERVAL_MS` | `120000` | intervalo do loop de polling em servidor fixo (faixa 30s..1h) |
| `COMMENT_POLL_MAX_MEDIA_PER_ACCOUNT` | `25` | máximo de posts consultados por conta em cada rodada |
| `COMMENT_POLL_MAX_PAGES` | `2` | páginas de 50 comentários lidas por post em cada rodada (faixa 1..10) |
| `BROADCAST_BATCH_SIZE` | `100` | destinatários por lote de disparo (faixa 1..100) |
| `BROADCAST_INTERVAL_MINUTES` | `15` | intervalo entre lotes de disparo, em minutos |
| `BROADCAST_SEND_DELAY_MS` | `500` | pausa entre DMs dentro do lote (faixa 0..5000 ms) |
| `BROADCAST_MAX_RECIPIENTS` | `10000` | limite de destinatários por campanha |
| `BROADCAST_WORKER_IDLE_MS` | `15000` | pausa do worker de disparos quando não há job vencido |
| `BROADCAST_MAX_ATTEMPTS` | `3` | tentativas por lote (job) em erro inesperado |
| `BROADCAST_LOCK_TIMEOUT_MS` | `600000` | tempo para recuperar job/destinatário preso em `PROCESSING` |
| `CRON_SECRET` | — | segredo de rotinas agendadas/cron externo (`Authorization: Bearer`); aceito em `/queue/cron`, `/broadcasts/cron`, `/notifications/weekly-cron` e `/plan/expire-cron` (header apenas, sem query string) |
| `PAYMENT_WEBHOOK_SECRET` | — | segredo alternativo **apenas das rotinas agendadas** (`/queue/cron` via `x-webhook-secret`/`secret` no corpo, `/notifications/weekly-cron` e `/plan/expire-cron`). Não é usado pelo webhook Cakto. |
| `SHORT_DOMAIN` | `PUBLIC_API_URL` ou `http://localhost:<PORT>` | domínio dos links `/r/:slug` (em produção recomenda-se `https://api.dmgo.com.br`, pois o `/r/:slug` é servido pela API) |
| `CLICK_IP_SALT` | `JWT_KEY` ou `dmgo-dev-salt` | sal do hash de IP nos cliques |
| `GATEWAY_PORT` | `3000` (exemplo; opcional) | porta do gateway local de desenvolvimento (`npm run dev:gateway`). Não altera `PORT` da API. |
| `API_TARGET` / `FRONT_TARGET` | `http://localhost:2222` / `http://localhost:5173` | destinos do gateway dev para `/api*` e demais paths |

### 4.1 Rotinas agendadas

Em produção (VPS Oracle Cloud) o processo contínuo já executa as rotinas internas: worker FIFO,
polling de comentários (a cada `COMMENT_POLL_INTERVAL_MS`), broadcasts, sweep/expurgo Cakto e
expiração de assinaturas. As rotas a seguir existem para admin e para agendador externo/scripts
(autenticadas por `CRON_SECRET` ou `PAYMENT_WEBHOOK_SECRET`):

- `GET/POST /api/v1/notifications/weekly-cron` — resumo semanal (equivale a segundas, 11h UTC);
- `GET/POST /api/v1/queue/cron` — polling + até 5 lotes (retorna `skipped: true` se o serviço
  contínuo já estiver ativo na instância);
- `POST /api/v1/broadcasts/cron` — processa até 5 jobs de lote vencidos;
- `POST /api/v1/plan/expire-cron` — vencimentos de Gift/assinaturas, avisos por e-mail e desligamento de automações.

## 5. Planos e pagamentos (webhook Cakto)

O catálogo comercial tem **3 planos pagos**: `criador`, `pro` e `agencia`; `free` é apenas o
sentinela interno de "sem plano/sem acesso" (paywall; não existe plano gratuito).
O webhook Cakto só concede os 3 planos pagos, sempre pelo **mapeamento local no banco**
(`tb_caktoMappings`, editável em `/gestao` → **Fila e webhooks**), com prioridade de `offer.id`
sobre `product.id` — o plano nunca vem de variáveis de ambiente por produto.

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `CAKTO_WEBHOOK_SECRET` | — | segredo(s) do webhook (HMAC `X-Cakto-Signature` e fallback `secret` do corpo). Vários webhooks = separados por vírgula. **Sem ele o webhook responde 503.** |
| `CAKTO_ALLOW_BODY_SECRET` | `true` em dev / `false` em `PRODUCTION` | aceita o `secret` do corpo como fallback somente quando NÃO há headers de assinatura; com `X-Cakto-Signature`/`X-Cakto-Timestamp` presentes o HMAC precisa ser válido |
| `CAKTO_WEBHOOK_TOLERANCE_SECONDS` | `300` | tolerância do `X-Cakto-Timestamp` (faixa 30–900) |
| `CAKTO_WEBHOOK_URL` | — | URL pública do webhook para log/diagnóstico (opcional; padrão `PUBLIC_API_URL + /api/v1/payments/webhooks/cakto`) |
| `CAKTO_EVENTS_RETENTION_DAYS` | `30` | retenção dos logs do webhook em dias (`0` desliga o expurgo) |
| `CRON_SECRET` / `PAYMENT_WEBHOOK_SECRET` | — | rotinas agendadas (ver §4) |

Detalhes completos (HMAC, payload, allowlist, mapeamento, admin API) em
[`INTEGRACAO_CAKTO.md`](INTEGRACAO_CAKTO.md).

## 6. Administração

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `ADMIN_EMAILS` | `pedroorf@gmail.com` | e-mails promovidos a admin; o dono recebe `pro` + `manualAccess` |
| `ADMIN_STRICT` | `false` | `true` rebaixa qualquer admin fora de `ADMIN_EMAILS` |
| `ADMIN_NOTIFY_EMAIL` | `SUPPORT_EMAIL` | destino de alertas administrativos |
| `SUPPORT_EMAIL` | `contato@dmgo.com.br` | destino interno de alertas administrativos |
| `SUPPORT_WHATSAPP` | `+55 (99) 98408-2145` | número exibido nos textos de suporte |
| `SUPPORT_WHATSAPP_URL` | `https://wa.me/5599984082145` | link do WhatsApp usado nos e-mails |

## 7. E-mail transacional

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `EMAIL_PROVIDER` | vazio (ou `smtp`) | `resend` usa a API do Resend; vazio/`smtp` usa SMTP; sem nenhum, modo console |
| `RESEND_API_KEY` | — | chave do Resend |
| `EMAIL_FROM` | `DMGo <no-reply@dmgo.com.br>` | remetente |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | — / `587` / `port===465` | servidor SMTP |
| `SMTP_USERNAME` / `SMTP_PASSWORD` | — | credenciais SMTP |
| `SMTP_FROM` | `EMAIL_FROM` | remetente SMTP |

Sem provedor configurado em desenvolvimento, links de confirmação/recuperação são impressos no
console e devolvidos em campos `dev*` da resposta. Em produção, o cadastro é recusado se não
houver provedor configurado (`isEmailConfigured`).

Identidade dos e-mails: marca **DMGo**, cores `#0d9488` (teal), `#2563eb` (azul) e `#f59e0b`
(âmbar), remetente `no-reply@dmgo.com.br`, suporte pelo WhatsApp **+55 (99) 98408-2145**
(`https://wa.me/5599984082145`). `SUPPORT_EMAIL` permanece apenas como destino interno dos
alertas administrativos.

## 8. Exemplo mínimo de `.env` local

```env
ENVIRONMENT=DEVELOP
PORT=2222
JWT_KEY=dev-secret-persistente
MONGO_URI=mongodb://127.0.0.1:27017/dmgo
FRONT_URL=http://localhost:5173
# Em dev com túnel cloudflared apontando para o gateway (npm run dev:gateway):
# PUBLIC_API_URL=https://xxxx.trycloudflare.com
META_GRAPH_ENABLED=false
QUEUE_WORKER_ENABLED=true
# CAKTO_WEBHOOK_SECRET=segredo-do-webhook-cakto
```

## 9. Produção — checklist

> Modelo pronto em **`API/.env.production.example`** (front `https://app.dmgo.com.br`, API
> `https://api.dmgo.com.br`, CORS, redirect OAuth e webhook Cakto já nos domínios de produção).
> No front, **`FRONT/.env.production`** define `VITE_API_URL=https://api.dmgo.com.br` e os links
> de checkout Cakto (também embutidos como padrão em `src/lib/checkout.ts`).
> No Atlas, o banco de produção é `dmgo_prod` (`MONGO_ENVIRONMENT=dmgo_prod`); em dev local use
> `dmgo_dev`.

- [ ] `JWT_KEY` forte e exclusivo (também assina o `state` do OAuth)
- [ ] `TOKEN_ENCRYPTION_KEY` de 32 bytes
- [ ] `ENVIRONMENT=PRODUCTION`, `FRONT_URL=https://app.dmgo.com.br`, `PUBLIC_API_URL=https://api.dmgo.com.br`, `SHORT_DOMAIN=https://api.dmgo.com.br` e `MONGO_ENVIRONMENT=dmgo_prod`
- [ ] `META_APP_ID`, `META_APP_SECRET` e `META_WEBHOOK_VERIFY_TOKEN`
- [ ] `META_OAUTH_REDIRECT_URI=https://api.dmgo.com.br/api/v1/social-accounts/oauth/callback`, idêntico ao app da Meta
- [ ] Front e API no mesmo site base (`app.dmgo.com.br` + `api.dmgo.com.br`, ambos sob `dmgo.com.br`) para o cookie `SameSite=Lax` do OAuth; CORS com `credentials: true` e front com `credentials: 'include'` (já no código)
- [ ] `META_LOGIN_CONFIG_ID` do Login for Business (ou `META_OAUTH_SCOPES` revisados)
- [ ] `CAKTO_WEBHOOK_SECRET` configurado e webhook `https://api.dmgo.com.br/api/v1/payments/webhooks/cakto` cadastrado no painel da Cakto (em `PRODUCTION` o fallback body secret já fica desligado por padrão; use `CAKTO_ALLOW_BODY_SECRET=true` apenas se necessário)
- [ ] Mapeamentos produto/oferta → plano (`criador`/`pro`/`agencia`) ativos: os 6 padrão (oferta + produto de cada plano) são inseridos no boot; confira em `/gestao → Fila e webhooks`
- [ ] `CRON_SECRET` (e, se usar `PAYMENT_WEBHOOK_SECRET` para crons, defina-o também)
- [ ] Provedor de e-mail configurado (Resend ou SMTP) com o remetente `DMGo <no-reply@dmgo.com.br>`
- [ ] `CLICK_IP_SALT` próprio
- [ ] MongoDB Atlas com backup e índice único criados
