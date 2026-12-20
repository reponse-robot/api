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
| `META_APP_SECRET` | — | App Secret para validar `x-hub-signature-256`; **obrigatório em produção** (sem ele o webhook responde 503) |
| `META_VERIFY_TOKEN` | — | token de verificação do webhook (`hub.verify_token`) |
| `META_GRAPH_VERSION` | `v21.0` | versão da Graph API |
| `META_GRAPH_BASE_URL` | `https://graph.facebook.com` | base da Graph API |
| `META_GRAPH_ENABLED` | `true` | `false` força envios simulados apenas em desenvolvimento; em produção é erro explícito |
| `TOKEN_ENCRYPTION_KEY` | derivada em dev | 64 hex ou base64 de 32 bytes para AES-256-GCM; **obrigatória em produção** no primeiro uso |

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
| `SHORT_DOMAIN` | `API_PUBLIC_URL` ou `http://localhost:<PORT>` | domínio dos links `/r/:slug` |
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

- [ ] `JWT_KEY` forte e exclusivo
- [ ] `TOKEN_ENCRYPTION_KEY` de 32 bytes
- [ ] `META_APP_SECRET` e `META_VERIFY_TOKEN`
- [ ] `PAYMENT_WEBHOOK_SECRET` e `CRON_SECRET`
- [ ] `FRONT_URL=https://comentou.app.br` (nunca localhost)
- [ ] `SHORT_DOMAIN` público apontando para a API/domínio curto
- [ ] Provedor de e-mail configurado (Resend ou SMTP)
- [ ] `CLICK_IP_SALT` próprio
- [ ] MongoDB Atlas com backup e índice único criados
