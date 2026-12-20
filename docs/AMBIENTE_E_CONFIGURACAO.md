# Ambiente e configuração — Comentou API

Todas as variáveis são lidas em `src/config/env.ts` (`dotenv`) e documentadas em `.env.example`.
Variáveis ausentes assumem defaults seguros para desenvolvimento; em produção algumas são
obrigatórias.

## 1. Servidor e autenticação

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `ENVIRONMENT` | `DEVELOP` | `PRODUCTION` ativa exigências de produção |
| `PORT` | `2222` | porta HTTP |
| `TRUST_PROXY` | `1` | saltos de proxy confiados por `req.ip` (rate limit). `1` para Vercel/um proxy reverso; `0` desliga; ou número de saltos |
| `PUBLIC_API_URL` | `http://localhost:<PORT>` (em `SHORT_DOMAIN`/dev) | base pública HTTPS da API, **sem barra final** — mesmo padrão do `../automatize/api`. Em dev use a URL do túnel/redirecionador (ex.: `https://xxxx.trycloudflare.com`); em produção ex.: `https://api.comentou.app.br`. Deriva o redirect OAuth padrão (`/api/v1/social-accounts/oauth/callback`), a URL do webhook (`/api/v1/social-accounts/webhooks/meta`) e `SHORT_DOMAIN`. Alias legado: `API_PUBLIC_URL` |
| `JWT_KEY` | — | segredo do JWT; **obrigatório em produção** (erro no boot se ausente) |
| `JWT_EXPIRES_IN` | `7d` | validade do token |
| `FRONT_URL` / `APP_URL` | `http://localhost:5173` | URL pública do front usada em e-mails e CORS; `FRONT_URL` tem prioridade |
| `CORS_ORIGINS` | — | origens extras permitidas, separadas por vírgula |

CORS (`src/config/cors.ts`): em produção, libera `https://comentou.app.br`,
`https://www.comentou.app.br`, `https://comentou-front.vercel.app`, previews `https://comentou-*.vercel.app` e `CORS_ORIGINS`
(origens `localhost` são filtradas de `CORS_ORIGINS` em produção). Em desenvolvimento, qualquer
origem é aceita.

## 2. Banco de dados

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `MONGO_URI` | — | URI completa MongoDB/Atlas (ex.: `mongodb://127.0.0.1:27017/comentou`); se ausente, usa o formato abaixo |
| `MONGO_USER` / `MONGO_PASSWORD` / `MONGO_URL` | — | alternativa no formato Atlas (`mongodb+srv://user:pass@url/banco`) |
| `MONGO_ENVIRONMENT` | `comentou` | nome do banco no formato Atlas |

A conexão em `providers/mongoose.ts` é cacheada entre invocações (compatível com serverless).
No boot e a cada invocação, `migratePlanCatalog()` e `migrateUserTypes()` são executados antes
das rotas.

## 3. Meta (Instagram/Facebook)

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `META_APP_ID` | — | App ID do app da Meta; **obrigatório para habilitar o OAuth** (sem ele o botão automático fica indisponível e só a conexão manual funciona) |
| `META_APP_SECRET` | — | App Secret para validar `x-hub-signature-256` e trocar o `code` OAuth no servidor; **obrigatório em produção** (sem ele o webhook responde 503) e para o OAuth |
| `META_LOGIN_CONFIG_ID` | — | Configuration ID do Facebook Login for Business / Unified Login. Quando definido, o diálogo usa `config_id` e ignora `META_OAUTH_SCOPES`. Sem ele, o OAuth usa os escopos de fallback |
| `META_OAUTH_REDIRECT_URI` | `PUBLIC_API_URL` + `/api/v1/social-accounts/oauth/callback`; em dev, se ausente, `http://localhost:<PORT>/api/v1/social-accounts/oauth/callback`; em `PRODUCTION` fica **vazio** se `META_OAUTH_REDIRECT_URI`/`PUBLIC_API_URL` não existirem | URL de callback do OAuth (**não é o webhook**); precisa ser **idêntica** à cadastrada no app da Meta e **HTTPS em produção** (HTTP só em localhost/127.0.0.1 em dev). Em produção defina explicitamente (ex.: `https://api.comentou.app.br/api/v1/social-accounts/oauth/callback`); sem redirect válido o OAuth fica desabilitado e nunca é gerada URL com localhost. Alias legado aceito: `META_REDIRECT_URI` |
| `META_OAUTH_SCOPES` | `pages_show_list,pages_read_engagement,pages_manage_engagement,pages_messaging,instagram_basic,instagram_manage_comments,instagram_manage_messages,business_management` | escopos usados quando não há `META_LOGIN_CONFIG_ID` |
| `META_OAUTH_STATE_TTL_MS` | `600000` (10 min) | validade do `state` assinado do OAuth (HMAC-SHA256) |
| `META_OAUTH_SESSION_TTL_MS` | `900000` (15 min) | validade da sessão temporária de seleção de contas (`tb_oauthSessions`, índice TTL) |
| `META_WEBHOOK_VERIFY_TOKEN` | — | token de verificação do webhook (`hub.verify_token`), igual ao cadastrado no painel da Meta. Alias legado: `META_VERIFY_TOKEN` |

**URLs da Meta (padrão adotado do `../automatize/api`)** — todas derivam de `PUBLIC_API_URL`:

| Uso | Caminho na API | Exemplo com `PUBLIC_API_URL=https://api.comentou.app.br` |
| --- | --- | --- |
| Callback OAuth | `/api/v1/social-accounts/oauth/callback` | `https://api.comentou.app.br/api/v1/social-accounts/oauth/callback` |
| Webhook Meta (principal) | `/api/v1/social-accounts/webhooks/meta` | `https://api.comentou.app.br/api/v1/social-accounts/webhooks/meta` |
| Webhook Meta (alias legado) | `/api/v1/webhooks/meta` | `https://api.comentou.app.br/api/v1/webhooks/meta` |
| Webhook de pagamento | `/api/v1/webhooks/payments/:provider` | `https://api.comentou.app.br/api/v1/webhooks/payments/cakto` |
| `META_GRAPH_VERSION` | `v21.0` | versão da Graph API e do diálogo OAuth |
| `META_GRAPH_BASE_URL` | `https://graph.facebook.com` | base da Graph API |
| `META_GRAPH_ENABLED` | `true` | `false` força envios simulados apenas em desenvolvimento; em produção é erro explícito |
| `TOKEN_ENCRYPTION_KEY` | derivada em dev | 64 hex ou base64 de 32 bytes para AES-256-GCM (tokens das contas e das sessões OAuth); **obrigatória em produção** no primeiro uso |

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

## 4. Fila FIFO e cron

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `QUEUE_BATCH_SIZE` | `100` | itens por lote |
| `QUEUE_IDLE_MS` | `2000` | pausa do worker com fila vazia |
| `QUEUE_CYCLE_MS` | `200` | pausa entre lotes com itens |
| `QUEUE_MAX_ATTEMPTS` | `3` | tentativas por item |
| `QUEUE_LOCK_TIMEOUT_MS` | `300000` | tempo para considerar item travado |
| `QUEUE_WORKER_ENABLED` | `true` | liga o worker contínuo em servidor fixo |
| `CRON_SECRET` | — | segredo do Vercel Cron (`Authorization: Bearer`); aceito em `/queue/cron`, `/notifications/weekly-cron` (header apenas, sem query string) |
| `SHORT_DOMAIN` | `PUBLIC_API_URL` ou `http://localhost:<PORT>` | domínio dos links `/r/:slug` |
| `CLICK_IP_SALT` | `JWT_KEY` ou `comentou-dev-salt` | sal do hash de IP nos cliques |

No `vercel.json`:

- `GET /api/v1/notifications/weekly-cron` — `0 11 * * 1` (segundas, 11h UTC);
- `GET /api/v1/queue/cron` — `*/5 * * * *` (a cada 5 minutos).

## 5. Planos e pagamentos

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `PAYMENT_WEBHOOK_SECRET` (ou `WEBHOOK_CAKTO_PASS`) | — | segredo de webhooks de pagamento, `/plan/expire-cron`, `/queue/cron` e `/notifications/weekly-cron`; **obrigatório em produção** |
| `CAKTO_PRODUCT_CRIADOR_ID` (ou legado `CAKTO_PRODUCT_BASIC_ID`) | — | produto Cakto que libera o plano Criador |
| `CAKTO_PRODUCT_PRO_ID` | — | produto Cakto que libera o Pro |
| `CAKTO_PRODUCT_AGENCIA_ID` | — | produto Cakto que libera a Agência |

## 6. Administração

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `ADMIN_EMAILS` | `pedroorf@gmail.com` | e-mails promovidos a admin; o dono recebe `pro` + `manualAccess` |
| `ADMIN_STRICT` | `false` | `true` rebaixa qualquer admin fora de `ADMIN_EMAILS` |
| `ADMIN_NOTIFY_EMAIL` | `SUPPORT_EMAIL` | destino de alertas administrativos |
| `SUPPORT_EMAIL` | `contato@comentou.app.br` | e-mail de suporte exibido |

## 7. E-mail transacional

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `EMAIL_PROVIDER` | vazio (ou `smtp`) | `resend` usa a API do Resend; vazio/`smtp` usa SMTP; sem nenhum, modo console |
| `RESEND_API_KEY` | — | chave do Resend |
| `EMAIL_FROM` | `Comentou <no-reply@comentou.app.br>` | remetente |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | — / `587` / `port===465` | servidor SMTP |
| `SMTP_USERNAME` / `SMTP_PASSWORD` | — | credenciais SMTP |
| `SMTP_FROM` | `EMAIL_FROM` | remetente SMTP |

Sem provedor configurado em desenvolvimento, links de confirmação/recuperação são impressos no
console e devolvidos em campos `dev*` da resposta. Em produção, o cadastro é recusado se não
houver provedor configurado (`isEmailConfigured`).

Identidade dos e-mails: marca **Comentou**, cores `#d91a70`, `#7c3aed` e `#f97316`, remetente
`no-reply@comentou.app.br`, suporte `contato@comentou.app.br`.

## 8. Exemplo mínimo de `.env` local

```env
ENVIRONMENT=DEVELOP
PORT=2222
JWT_KEY=dev-secret
MONGO_URI=mongodb://127.0.0.1:27017/comentou
FRONT_URL=http://localhost:5173
META_GRAPH_ENABLED=false
QUEUE_WORKER_ENABLED=true
```

## 9. Produção — checklist

- [ ] `JWT_KEY` forte e exclusivo (também assina o `state` do OAuth)
- [ ] `TOKEN_ENCRYPTION_KEY` de 32 bytes
- [ ] `META_APP_ID`, `META_APP_SECRET` e `META_WEBHOOK_VERIFY_TOKEN`
- [ ] `META_OAUTH_REDIRECT_URI` explícito e **HTTPS** (`https://<API>/api/v1/social-accounts/oauth/callback`), idêntico ao app da Meta (sem ele e sem `PUBLIC_API_URL` o OAuth fica desabilitado em produção)
- [ ] Front e API no mesmo site (ex.: `comentou.app.br` + `api.comentou.app.br`) para o cookie `SameSite=Lax` do OAuth; CORS com `credentials: true` e front com `credentials: 'include'` (já no código)
- [ ] `META_LOGIN_CONFIG_ID` do Login for Business (ou `META_OAUTH_SCOPES` revisados)
- [ ] `PAYMENT_WEBHOOK_SECRET` e `CRON_SECRET`
- [ ] `FRONT_URL=https://comentou.app.br` (nunca localhost)
- [ ] `SHORT_DOMAIN` público apontando para a API/domínio curto
- [ ] Provedor de e-mail configurado (Resend ou SMTP)
- [ ] `CLICK_IP_SALT` próprio
- [ ] MongoDB Atlas com backup e índice único criados
