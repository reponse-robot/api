# Referência da API — DMGo

Base: `/api/v1` (exceto health e redirect de links). Todas as respostas de sucesso seguem
`{ "success": true, "data": … }`; erros seguem
`{ "success": false, "message": "…", "code"?: "…", …extra }`.

Autenticação: header `Authorization: Bearer <jwt>`.

## 1. Saúde

| Método | Rota | Acesso | Retorno |
| --- | --- | --- | --- |
| GET | `/health` e `/api/v1/health` | público | `{ status: 'ok', service: 'DMGo API' }` |

## 2. Autenticação (`/auth`)

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| POST | `/auth/register` | desativado | responde `403 REGISTRATION_DISABLED`: contas são criadas somente pelo admin (`POST /users`) ou pelo webhook da Cakto |
| POST | `/auth/login` | público | retorna `{ token, user }`; 403 `EMAIL_NOT_VERIFIED` (com e-mail), `ACCOUNT_BLOCKED`, `ACCOUNT_INACTIVE` |
| POST | `/auth/verify-email` | público | body `{ token }`; ativa a conta (`status=active`, `emailVerified=true`), gera nova senha forte, envia e-mail com os dados de acesso (`passwordEmailDelivered` na resposta) e retorna sessão |
| POST | `/auth/resend-verification` | público | body `{ email }`; resposta genérica, não revela existência de conta |
| POST | `/auth/forgot-password` | público | body `{ email }`; envia link de redefinição (1h, uso único) para `/redefinir-senha?token=...`; em dev sem provedor devolve `resetUrl` |
| POST | `/auth/reset-password` | público | body `{ token, password }`; redefine a senha e apaga `resetTokenHash`/`resetTokenExpires` atomicamente (token não pode ser reutilizado) |

O fluxo de recuperação fica disponível na tela de login (`/login` → link “Esqueci a senha” →
`/esqueci-senha` → `/redefinir-senha`). Qualquer troca de senha (recuperação, autoatendimento ou
admin) também limpa tokens de recuperação pendentes.

Proteções: senha mínima de 8 caracteres (hash bcrypt), hash SHA-256 de tokens de
verificação/redefinição, verificação com validade de 30 minutos, reenvio genérico (não revela
contas), cadastro público desativado (`403 REGISTRATION_DISABLED`; contas criadas pelo admin ou
pelo webhook Cakto), rate limit em
memória por IP/e-mail (`429` com `code: RATE_LIMITED` e `Retry-After`). O link de redefinição
(`resetUrl`) só é devolvido em desenvolvimento quando o e-mail não foi entregue; em produção
nunca sai na resposta. Contas em `ADMIN_EMAILS` já nascem `type=admin` no plano `pro` com
`manualAccess=true` e ainda precisam confirmar o e-mail.

## 3. Usuário logado (`/users`)

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/users/me` | perfil do usuário autenticado |
| PUT | `/users/me` | atualiza `name` |
| PUT | `/users/me/password` | body `{ currentPassword, newPassword }`; exige a senha atual válida (`400 INVALID_CURRENT_PASSWORD`) e apaga tokens de recuperação pendentes |
| PUT | `/users/me/preferences` | body `{ weeklyEmailEnabled }` |
| GET | `/users/me/privacy` | resumo LGPD: `user`, `counts` (`socialAccounts`, `automations`, `shortLinks`, `linkClicks`, `interactions`, `logs`), `stored[]`, `notStored[]` |
| GET | `/users/me/data` | cópia JSON completa dos dados (não exige `exportData`) |
| DELETE | `/users/me` | exclui a conta e todos os dados vinculados |

### Administração de usuários (admin)

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/users` | lista usuários com status, verificação, plano, tipo, criação, `manualAccess`, `isGift`, `giftExpired`, `accessExpiresAt`, `accessExpiredAt` |
| POST | `/users` | cria usuário **pendente** (`status=inactive`, `emailVerified=false`): `{ name, email, type, plan, gift?, giftPlan?, giftDays? }`; `gift` padrão `true` para plano pago (Gift/cortesia), `plan: 'gift'` espelha `giftPlan` (`criador`/`pro`/`agencia`, padrão `pro`) e `giftDays` define a validade (1–3650; `0` = sem expiração; omitido/`null`/vazio = 90 dias); envia e-mail de validação (`/validate?token=...`) e retorna `verificationSent` (e `verificationUrl` em dev sem provedor). Ao validar o e-mail o usuário é ativado e recebe a senha por e-mail. Não aceita senha inicial |
| PUT | `/users/:userId` | atualiza `name`, `email`, `password?`, `sendCredentials?`, `generatePassword?`, `type`, `plan`/`gift?`/`giftPlan?`/`giftDays?` (Gift/cortesia: omitido preserva o Gift e sua data; `giftDays` novo (1–3650; `0` = sem expiração; `null`/vazio = não informado) recalcula a validade e limpa `accessExpiredAt`/aviso; `giftDays` sem `plan`/`gift` estende ou reativa Gift ativo/vencido; `plan: 'free'` com `accessExpiredAt` preserva o histórico de “Plano vencido”), `status`; com `sendCredentials: true` e senha vazia gera nova senha forte e envia por e-mail; retorna extras `generatedPassword?`/`credentialsEmail?` |
| PATCH | `/users/:userId/password` | body `{ newPassword?, password?, generate?, sendEmail?, sendCredentials? }`; redefine senha (manual ou gerada aleatoriamente) e, com `sendEmail`/`sendCredentials`, envia credenciais por e-mail; retorna `generatedPassword?`/`credentialsEmail?` |
| PATCH | `/users/:userId/plan` | body `{ plan, gift?, giftPlan?, giftDays? }`; aplica plano (`planSource=admin`). `plan: 'gift'` + `giftPlan` (ou `gift: true` + plano pago) concede Gift espelhando o plano escolhido; `giftDays` define a validade (1–3650; `0` sem expiração; omitido/`null`/vazio mantém a data de um Gift existente ou usa 90 dias num novo Gift); `gift=false` remove o Gift. `free` = "Sem plano (sem acesso)" — usado para revogar; planos comerciais válidos: `criador`, `pro` e `agencia`. Gift nunca tem acesso administrativo (`type=user`) |
| PATCH | `/users/:userId/type` | body `{ type }` (`user`/`admin`); admin não pode se rebaixar |
| PATCH | `/users/:userId/status` | body `{ status }` (`active`, `inactive` = pendente de e-mail, `blocked` = desativado); ao sair de `active` desliga as automações; admin não pode se desativar |

Regras: admin não remove o próprio tipo admin nem desativa a si mesmo; e-mail é único. `plan: 'gift'` é aceito como pseudo-plano somente admin (grava o plano pago de `giftPlan` ou `pro` + `manualAccess=true` + `type=user`); Gift espelha Criador, Pro ou Agência, tem validade em dias (`accessExpiresAt`), não aparece no catálogo/vendas e só pode ser definido por admin. Ao vencer (Gift ou assinatura), `GET /plan/access` bloqueia todos os recursos (`expired=true`), a rotina diária desliga as automações e envia aviso por e-mail; após pagamento o plano é reativado, mas as automações só voltam quando religadas manualmente.

## 4. Contas sociais (`/social-accounts`) — recurso `socialAccounts`

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/social-accounts` | lista contas do usuário (sem tokens) com `healthStatus`, `lastWebhookAt` |
| POST | `/social-accounts` | `{ platform, externalId, username, accessToken, refreshToken?, tokenExpiresAt?, metadata? }` |
| PUT | `/social-accounts/:accountId` | `{ username?, isActive?, accessToken?, refreshToken?, tokenExpiresAt?, metadata? }` |
| POST | `/social-accounts/:accountId/health-check` | valida token na Graph API e atualiza `healthStatus` |
| POST | `/social-accounts/:accountId/subscribe-webhook` | autenticado (dono) + `socialAccounts`; só conta `INSTAGRAM` com token válido. Chama `POST /<v>/{ig-user-id}/subscribed_apps` (`subscribed_fields=comments,messages` no corpo form-urlencoded), atualiza `metadata.webhookSubscribedAt` (ISO) e limpa `webhookSubscriptionError`; retorna `{ account, ok: true, detail }`. Conta não-Instagram → `400 WEBHOOK_SUBSCRIPTION_UNSUPPORTED`; token inválido → `422 INSTAGRAM_TOKEN_INVALID`; falha na Meta → `502 WEBHOOK_SUBSCRIPTION_FAILED` com mensagem sanitizada e metadata de erro persistida |
| GET | `/social-accounts/:accountId/posts?limit=25` | autenticado (dono) + `socialAccounts`; `limit` 1..50 (default 25). `INSTAGRAM`: `GET /<v>/{externalId}/media?fields=id,caption,media_type,permalink,thumbnail_url,timestamp&limit=...`; `FACEBOOK`: `GET /<v>/{externalId}/posts?fields=id,message,permalink_url,created_time&limit=...`. Retorna `{ platform, posts: [{ id, caption, mediaType, permalink, thumbnailUrl, timestamp }] }` (FB: `caption=message`, `permalink=permalink_url`, `timestamp=created_time`; `mediaType`/`thumbnailUrl` null). Nunca retorna token. Plataforma não suportada (`TIKTOK`) → `400 POSTS_PLATFORM_UNSUPPORTED`; token inválido → `422 SOCIAL_ACCOUNT_TOKEN_INVALID`; erro da Meta/rede → `502 META_POSTS_FETCH_FAILED` com mensagem sanitizada |
| POST | `/social-accounts/:accountId/resolve-post` | autenticado (dono) + `socialAccounts`; body `{ url }` (link completo ou ID puro). ID puro → `{ postId, matchedBy: 'id' }` sem chamar a Meta. Instagram: extrai shortcode de `/p/<code>`, `/reel/<code>`, `/tv/<code>`; casa permalink nos posts recentes (`matchedBy: 'permalink'`) ou usa fallback shortcode → media ID validado em `GET /{mediaId}?fields=id,permalink` (`matchedBy: 'shortcode'`); não achou → `422 POST_NOT_FOUND`. Facebook: extrai de `/posts/<id>`, `/permalink.php?story_fbid=...&id=...`, `/photo.php?fbid=...`, casa com posts recentes (`permalink`) ou devolve ID combinado `<pageId>_<postId>` (`matchedBy: 'url'`) mesmo se a listagem falhar (sem permissão); não reconhecido → `400 INVALID_POST_URL`. Plataforma não suportada → `400 POSTS_PLATFORM_UNSUPPORTED`; token inválido → `422 SOCIAL_ACCOUNT_TOKEN_INVALID` |
| DELETE | `/social-accounts/:accountId` | remove a conta e as automações vinculadas |

- `platform`: `INSTAGRAM` | `FACEBOOK` | `TIKTOK` (TikTok retorna 403 com aviso de beta ou exige
  recurso `tiktokBeta`).
- Criação exige `externalId` com pelo menos 3 caracteres; duplicidade `(platform, externalId)` → 409.
- Limite de contas: `access.maxSocialAccounts` (não-admin). Acima do limite → 403.
- `metadata.instagramBusinessId` é usado no loop guard; `metadata.mock=true` simula envios.
- Tokens são criptografados com AES-256-GCM e nunca retornados. `GET /posts` e `POST /resolve-post`
  usam o token descriptografado da conta apenas em `access_token` da query da Graph API (nunca
  em log/erro). O fallback shortcode → media ID do Instagram é o alfabeto base64 custom
  (`A-Z a-z 0-9 - _`, `id = id * 64 + index`), não a fonte principal; a fonte principal é o
  permalink dos posts recentes.

### OAuth oficial da Meta (`/social-accounts/oauth`) — recurso `socialAccounts`

Fluxo multi-usuário com Facebook Login for Business (`config_id` ou escopos) para conectar
Páginas do Facebook e contas Instagram Professional. Passo a passo do app Meta, modelos
`tb_oauthSessions`/`tb_userLocks` e segurança em [`META_OAUTH.md`](META_OAUTH.md).

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/social-accounts/oauth/status` | autenticado | `{ enabled, hasConfigId, missing }` — informa se o OAuth está configurado, sem segredos. `enabled` exige `META_APP_ID`, `META_APP_SECRET`, redirect URI válido (HTTPS em produção; HTTP localhost só em dev) e `META_LOGIN_CONFIG_ID`/`META_OAUTH_SCOPES`. O front desabilita o botão principal quando `enabled=false` |
| POST | `/social-accounts/oauth/start` | autenticado (rate limit 20/min por IP e por usuário) | gera `state` assinado (HMAC + expiração) e nonce de uso único, grava o cookie `dmgo_oauth_nonce` (`HttpOnly; SameSite=Lax; Path=/api/v1/social-accounts/oauth; Max-Age=<TTL do state>`, `Secure` em produção, sem `Secure` em dev HTTP) e retorna `{ url }` do diálogo `https://www.facebook.com/<versão>/dialog/oauth` (`config_id` se `META_LOGIN_CONFIG_ID` existir; senão `scope`). Sem configuração (inclusive redirect ausente/inválido em produção) → `503 META_OAUTH_NOT_CONFIGURED`. O front chama com `credentials: 'include'`; a API responde CORS com `credentials: true` e origem do callback existente |
| GET | `/social-accounts/oauth/callback?code&state&error` | **público** (rate limit 60/min por IP) | a Meta redireciona o navegador para cá. Sempre apaga o cookie de nonce (`Max-Age=0`, sucesso ou erro). Exige `state` válido (HMAC + expiração) **e** cookie de nonce batendo em tempo constante com o nonce do state; sem cookie/divergente → `302 ?oauth=error&reason=invalid_state` sem trocar o `code`. Depois troca `code` por token utilizável no servidor (System User token sem expiração usa direto; `fb_exchange_token` é opcional e falha nele usa o token original), descobre contas via `/me/assigned_instagram_accounts` (Unified Login) + `/me/accounts` (Páginas + IG vinculado) e fallback tolerante `/me/instagram_accounts`, grava sessão temporária com tokens criptografados e responde `302` para `${APP_URL}/contas?oauth=<sessionId>` |
| GET | `/social-accounts/oauth/session/:sessionId` | autenticado (dono) + rate limit 60/min (IP e usuário) | `{ id, provider, expiresAt, candidates, limit, currentCount, availableSlots }`; cada candidato: `{ id (chave PLATFORM:externalId), platform, externalId, username, name, pageId, metadata, alreadyConnected, existingAccountId, available }` — **sem tokens**. `404 OAUTH_SESSION_NOT_FOUND`; expirada → `410 OAUTH_SESSION_EXPIRED` |
| POST | `/social-accounts/oauth/session/:sessionId/complete` | autenticado (dono) + rate limit 60/min (IP e usuário) | body `{ keys: string[] }` (chaves `candidate.id`). Claim atômico da sessão + lock por usuário (`tb_userLocks`); relê contas, planeja tudo antes de gravar (conflito, limite `plan.newKeys.length`, decrypt de todos os tokens) e então reconecta a conta do próprio usuário (atualiza token/username/`healthStatus=connected`/`lastError=null`) ou cria novas. Qualquer falha de gravação (inclusive `E11000` de corrida) faz rollback (deleta criadas, restaura snapshots das atualizadas) e restaura a sessão. Após gravar, para cada conta `INSTAGRAM`, faz inscrição best-effort nos webhooks (`subscribed_apps`, campos `comments,messages`) gravando `metadata.webhookSubscribedAt` ou `metadata.webhookSubscriptionError` — falha não desfaz a conexão. Retorna `{ connected: [...], updated: [...] }` (contas públicas sem tokens), sem campo `skipped` |
| DELETE | `/social-accounts/oauth/session/:sessionId` | autenticado (dono) | cancela a sessão temporária (`{ id, canceled: true }`) |

Retornos do callback (sempre `302` para `${APP_URL}/contas`, sem detalhes técnicos; motivos
passam por allowlist `normalizeOAuthErrorReason`, qualquer outro vira `meta_error`):

- `?oauth=<sessionId>` — sucesso, há contas para selecionar;
- `?oauth=empty` — nenhuma Página/IG utilizável na autorização;
- `?oauth=error&reason=<motivo>` — `access_denied`, `invalid_state`, `missing_code`, `config`,
  `meta_error` ou `server_error` (`invalid_state` cobre state inválido/expirado/adulterado,
  cookie de nonce ausente/divergente e CSRF).

Erros do `complete` (em todos os casos de falha a sessão é restaurada com os mesmos candidatos/
tokens criptografados/`expiresAt` e nada fica parcialmente gravado):

- `400 OAUTH_NO_SELECTION` / `OAUTH_INVALID_SELECTION` — seleção vazia ou chave desconhecida;
- `403 ACCOUNT_LIMIT_REACHED` — seleção ultrapassa `access.maxSocialAccounts` (admin sem
  limite). Extras: `{ limit, current, available }`; mensagem indica quantas ainda pode conectar;
- `409 ACCOUNT_ALREADY_CONNECTED` — alguma conta selecionada já pertence a outro usuário
  (inclusive corrida no índice único `(platform, externalId)`); rollback aplicado;
- `409 ACCOUNT_OPERATION_IN_PROGRESS` — lock do usuário ocupado por outra conexão/criação em
  andamento (`tb_userLocks`); aguardar e tentar novamente;
- `404 OAUTH_SESSION_NOT_FOUND` / `410 OAUTH_SESSION_EXPIRED` — sessão inexistente, de outro
  usuário, já utilizada ou expirada;
- `500` genérico — erro inesperado após o planejamento; rollback e restauração da sessão são
  executados antes de propagar (logs só com nome/código do erro);
- `429 RATE_LIMITED` — limite de requisições (header `Retry-After`). A sessão não é consumida
  quando a requisição é barrada pelo rate limit.

Notas: o callback é a única rota pública de `/social-accounts` (a segurança vem do `state`
assinado, do cookie `HttpOnly` de nonce vinculado ao navegador e da troca do `code` no
servidor); `GET /oauth/session`, `complete` e `cancel` exigem que a sessão pertença ao usuário
autenticado; tokens OAuth nunca são retornados em nenhuma resposta e ficam criptografados
(AES-256-GCM) em `tb_oauthSessions` e `tb_socialAccounts`. A criação manual
(`POST /social-accounts`) usa o mesmo lock por usuário e a mesma regra de limite
(`checkAccountQuota`), então OAuth + manual concorrentes não estouram `maxSocialAccounts`. As
contas criadas são compatíveis com health-check, webhook e worker.

## 5. Automações (`/automations`) — recurso `automations`

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/automations` | lista regras com nome da conta e do link |
| POST | `/automations` | cria regra |
| PUT | `/automations/:automationId` | atualiza campos enviados |
| PATCH | `/automations/:automationId/toggle` | alterna `isActive` (ou aceita `{ isActive }`) |
| POST | `/automations/:automationId/duplicate` | cria uma cópia da regra para o mesmo usuário com sufixo ` (cópia)` e `isActive: false` (pausada para revisão); valida se a conta social ainda existe |
| DELETE | `/automations/:automationId` | remove regra |

Campos:

```json
{
  "name": "Quero o link",
  "socialAccountId": "uuid",
  "postExternalId": null,
  "triggerType": "COMMENT_KEYWORD",
  "keywords": ["link", "quero"],
  "actionChannel": "BOTH",
  "publicTemplates": ["Já te enviei no direct! 💌"],
  "dmTemplates": ["{Oi|E aí}, {{nome}}! Aqui está: {{link}}"],
  "shortLinkId": "uuid",
  "cooldownMinutes": 60,
  "isActive": true
}
```

- `triggerType`: `COMMENT_ANY` | `COMMENT_KEYWORD` (keywords obrigatórias).
- `actionChannel`: `PUBLIC_REPLY` | `DIRECT_MESSAGE` | `BOTH`.
- Templates aceitam spintax `{a|b|c}` e variáveis `{{nome}}`, `{{username}}`, `{{link}}`.
  O template escolhido é sorteado por mensagem.
- `postExternalId` restringe a regra a um post; regra específica tem prioridade sobre a geral.
- `cooldownMinutes` evita responder a mesma pessoa pela mesma automação dentro da janela.

## 6. Links curtos (`/links`) — recurso `shortLinks`

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/links` | lista links com `shortUrl` e `clicks7d` |
| POST | `/links` | `{ targetUrl, title, slug? }`; `slug` opcional `/^[a-z0-9-]{3,40}$/` |
| PUT | `/links/:linkId` | atualiza `title`, `targetUrl`, `slug` |
| DELETE | `/links/:linkId` | remove o link, os cliques e limpa automações vinculadas |
| GET | `/links/:linkId/clicks` | `{ link, totalClicks, uniqueVisitors, clicks }` (últimos 100) |

Redirect público: `GET /r/:slug` (montado na raiz e em `/api/v1/r/:slug`) registra o clique
(`clickedAt`, `ipHash` com sal, `userAgent`, `referer`), incrementa `totalClicks` e responde 302
para `targetUrl`. Slug inexistente → 404.

## 7. Atividade (`/activity`) — recurso `automations`

`GET /activity?status=&automationId=&socialAccountId=&platform=&limit=&offset=`

- `status`: `SENT` | `FAILED` | `SKIPPED_COOLDOWN` | `SKIPPED_QUOTA` (opcional).
- `limit` máximo 100 (padrão 20/50 conforme controller); `offset` para paginação.
- Retorno: `{ items, total, limit, offset }`; cada item traz `automationName` e `accountLabel`.

## 8. Dashboard (`/dashboard`)

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/dashboard/summary` | `requireActivePlan()` (plano ativo, Gift ou admin) | plano (`isGift`, `isAdmin`, `isPaid`, `expired`, `expiresAt`), cota (`monthlyQuota`, `used`, `remaining`, `percent`), contagens, interações (hoje/semana/mês/total), cliques (semana/mês/total); 403 `PLAN_REQUIRED` sem plano |
| GET | `/dashboard/analytics?days=30` | recurso `analytics` | séries diárias de interações e cliques, ranking por automação, plataforma, link e status; `days` entre 7 e 90 |

## 9. Planos (`/plan`) e catálogo (`/catalog`, `/orders`)

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/plan/access` | autenticado | plano efetivo, `billingPlan`, `planName`, `isPaid`, `isAdmin`, `isGift` (Gift ativo ou vencido), `expired` (paywall por Gift/assinatura vencida ou revogada; `false` para conta suspensa), `expiresAt` (vencimento do Gift ou da assinatura), `resources`, `canExport`, `source`, `monthlyQuota`, `monthlyActionsUsed`, `monthlyActionsRemaining`, `monthlyUsagePercent`, `quotaState` (`none`/`ok`/`warning`/`critical`/`exceeded`), `maxSocialAccounts`, `labels` |
| GET | `/plan/resources` | público | rótulos dos recursos |
| POST | `/plan/expire` | admin | executa a rotina de vencimentos agora: avisos por e-mail, expiração de Gift e assinaturas e desligamento das automações; retorna `{ checked, downgraded, skippedAdmin, skippedManual, giftsExpired, automationsDeactivated, notified }` |
| POST | `/plan/expire-cron` | segredo | mesma rotina para cron externo |
| GET | `/catalog/plans` | público (opcional auth) | planos ativos comerciais (3 pagos: `criador`, `pro`, `agencia`); `?all=1` com admin inclui inativos |
| GET | `/catalog/plans?all=1` | admin (com sessão relida do banco) | inclui planos inativos |
| POST | `/catalog/plans` | admin | cria plano pago; exige `priceMonthly > 0`, `monthlyQuota >= 1`, código ≠ `free` e no máximo 3 planos ativos (`400 PLAN_LIMIT_REACHED`) |
| PUT | `/catalog/plans/:planId` | admin | atualiza plano (código travado); preço > 0, cota >= 1; reativar com 3 ativos retorna `400 PLAN_LIMIT_REACHED` |
| DELETE | `/catalog/plans/:planId` | admin | exclui ou arquiva (se houver usuários no plano); `free` não é plano comercial e não existe no catálogo |
| GET | `/catalog/products` | `store` | serviços ativos da loja |
| GET | `/catalog/products/:slug` | `store` | detalhe do serviço |
| POST/PUT/DELETE | `/catalog/products[/:productId]` | admin | CRUD de serviços |
| GET | `/orders` | autenticado | meus pedidos |
| POST | `/orders` | `store` | cria pedido `{ productId, … }` |
| PATCH | `/orders/:orderId/cancel` | `store` | cancela meu pedido |
| GET | `/orders/admin/all` | admin | todos os pedidos |
| PATCH | `/orders/:orderId/status` | admin | atualiza status (`pending`, `paid`, `canceled`, `refunded`) |

Campos de plano: `code`, `name`, `tagline`, `priceMonthly`, `monthlyQuota`, `maxSocialAccounts`,
`features`, `resources`, `highlight`, `position`, `active`.

## 10. Exportação (`/export`)

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/export/capabilities` | autenticado | `canExport`, `resources`, `formats: ['pdf','csv','xlsx']`, plano e assinatura |
| GET | `/export/all` | `exportData` (Pro/Agência; admin passa sempre) | bundle completo: `user`, `socialAccounts` (sem tokens), `automationRules`, `shortLinks`, `linkClicks`, `interactionLogs`, `usagePeriods`, `orders`, `subscription` |

## 11. Notificações (`/notifications`)

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/notifications/weekly-summary` | autenticado | prévia do resumo da semana: interações, cliques, cota, automação destaque |
| POST | `/notifications/weekly-summary` | autenticado | envia o resumo agora para o próprio e-mail |
| GET/POST | `/notifications/weekly-cron` | `CRON_SECRET` ou `PAYMENT_WEBHOOK_SECRET` (segredo alternativo de rotinas agendadas) | envia o resumo para todos com opt-in (idempotente por semana) |

## 12. Fila FIFO (`/queue`)

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/queue/stats` | admin | `{ pending, processing, failed, workerRunning }` |
| POST | `/queue/run` | admin | body `{ batches?: 1..10 }`; recupera travados e processa lotes agora |
| POST | `/queue/poll` | admin | body `{ batches?: 1..10 }` (padrão 5); busca comentários novos via Graph API (fallback) e processa a fila agora; pode ser chamado mesmo com o serviço contínuo ativo |
| GET/POST | `/queue/cron` | `CRON_SECRET` (`Authorization: Bearer`) ou `PAYMENT_WEBHOOK_SECRET` (`x-webhook-secret`/`secret` no corpo; segredo alternativo de rotinas agendadas) | faz o polling de comentários (fallback) e processa até 5 lotes; se o serviço contínuo já estiver rodando nesta instância retorna `{ skipped: true, reason: 'SERVICE_ALREADY_RUNNING' }` sem iniciar outra busca; segredo em query não é aceito |

## 13. Disparos em lote (`/broadcasts`) — recurso `broadcasts` (Pro/Agência)

Público elegível: contatos que já interagiram com a conta (`tb_interactionLogs` com `status=SENT`);
não é possível listar todos os seguidores nem enviar DM fria pela API oficial da Meta.

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/broadcasts` | `broadcasts` | lista campanhas do usuário (mais recentes primeiro, até 100) |
| GET | `/broadcasts/audience?socialAccountId=` | `broadcasts` | `{ total, eligible, limit, source: 'interactions', batchSize, intervalMinutes }` |
| POST | `/broadcasts` | `broadcasts` | cria rascunho `{ name, socialAccountId, messageText }` (spintax aceito, máx. 1000 chars) e congela os destinatários elegíveis; limite `BROADCAST_MAX_RECIPIENTS` (10.000) |
| PUT | `/broadcasts/:id` | `broadcasts` | edita `name`/`messageText` somente em `DRAFT` |
| POST | `/broadcasts/:id/start` | `broadcasts` | inicia/retoma: enfileira lotes FIFO de até `batchSize` (100) espaçados `intervalMinutes` (15); 400 `BROADCAST_NO_RECIPIENTS`; 409 `BROADCAST_ALREADY_RUNNING` (já há campanha `SENDING` na conta) |
| POST | `/broadcasts/:id/pause` | `broadcasts` | pausa campanha `SENDING`; invalida geração/jobs pendentes e preserva os contatos ainda `PENDING` |
| POST | `/broadcasts/:id/cancel` | `broadcasts` | cancela `DRAFT`/`PAUSED` (em `SENDING` → 409 `BROADCAST_PAUSE_BEFORE_CANCEL`); pendentes viram `SKIPPED` |
| DELETE | `/broadcasts/:id` | `broadcasts` | exclui apenas `DRAFT` ou `CANCELED` (remove destinatários e jobs) |
| POST | `/broadcasts/cron` | segredo de cron (`CRON_SECRET`/`PAYMENT_WEBHOOK_SECRET`; em dev sem segredos é aberto) | processa até 5 jobs de lote vencidos (agendador externo) |

- Estados da campanha: `DRAFT` → `SENDING` → `COMPLETED` / `PAUSED` (retomável) / `CANCELED`.
- Cada DM enviada consome 1 execução da cota (admin não consome; falha estorna).
- Pausa automática com `lastError`: `quota-exhausted`, `token-error`, `too-many-failures`,
  `plan-required`, `account-inactive`, `account-not-found`, `batch-failed`.
- Detalhes de fila/ritmo em `DISPAROS_EM_LOTE.md`.

## 14. Webhooks e Cakto

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/social-accounts/webhooks/meta` | verificação `hub.mode`, `hub.verify_token`, `hub.challenge` (token em `META_WEBHOOK_VERIFY_TOKEN`). URL pública: `PUBLIC_API_URL` + este caminho |
| POST | `/social-accounts/webhooks/meta` | recebe eventos da Meta (assinatura `x-hub-signature-256`), enfileira na fila FIFO |
| POST | `/payments/webhooks/cakto` | webhook Cakto (público; corpo CRU; HMAC `X-Cakto-Signature`/`X-Cakto-Timestamp` ou fallback `secret` do corpo — fallback só sem headers de assinatura e default `false` em `PRODUCTION`; sem `CAKTO_WEBHOOK_SECRET` → `503`; registra `tb_caktoEvents` e responde `{ received, created, duplicates }`; em lote, itens já criados são enfileirados mesmo se um item posterior falhar) |
| GET | `/payments/webhooks/cakto` | health/diagnóstico público sem segredos (`{ provider, ok, configured, path }`) |
| GET | `/payments/cakto/status` | admin; configuração/contadores sem segredos (`configured`, `webhookUrl`, `toleranceSeconds`, `retentionDays`, `counts`) |
| POST | `/payments/cakto/process` | admin; processa eventos `RECEIVED` pendentes (`{ limit? }`) |
| GET | `/payments/cakto/events?status=&event=&q=&limit=&offset=` | admin; lista paginada sem payload completo + `retentionDays` |
| GET | `/payments/cakto/events/:id` | admin; evento completo com payload sanitizado |
| POST | `/payments/cakto/events/:id/retry` | admin; reprocessa `FAILED`/`RECEIVED` (idempotente, claim com token; `PROCESSED`/`IGNORED` → `409`; eventos de ciclo de vida sem conta/assinatura ficam `FAILED` reprocessáveis) |
| DELETE | `/payments/cakto/events/:id` | admin; remove o log do evento |
| POST | `/payments/cakto/events/delete` | admin; exclusão em massa (`ids`, filtros, `olderThanDays` ou `all=true`) |
| GET | `/payments/cakto/mappings` | admin; `{ mappings, plans }` (planos pagos ativos `criador`/`pro`/`agencia`) |
| POST | `/payments/cakto/mappings` | admin; cria/upsert `{ externalId, kind?, label?, planCode }` |
| PUT | `/payments/cakto/mappings/:id` | admin; edita `{ externalId?, kind?, label?, planCode?, active? }` |
| DELETE | `/payments/cakto/mappings/:id` | admin; remove mapeamento |

Detalhes em `WEBHOOKS_E_FILA_FIFO.md` e [`INTEGRACAO_CAKTO.md`](INTEGRACAO_CAKTO.md).

## 15. Códigos de status comuns

| Status | Quando |
| --- | --- |
| 400 | validação de campos (`sendError` com mensagem específica) |
| 401 | sem token, token inválido/expirado, segredo de webhook/cron inválido |
| 403 | recurso não liberado no plano, conta bloqueada/inativa/não verificada, admin tentando se autobloquear, limite de contas, TikTok beta |
| 404 | recurso não encontrado ou de outro usuário |
| 409 | duplicidade (e-mail, conta social, slug, evento), conta OAuth já conectada em outro usuário (`ACCOUNT_ALREADY_CONNECTED`), lock de usuário ocupado (`ACCOUNT_OPERATION_IN_PROGRESS`) ou webhook de pagamento em processamento |
| 410 | sessão temporária de OAuth expirada (`OAUTH_SESSION_EXPIRED`) |
| 429 | rate limit de autenticação e das rotas OAuth (`RATE_LIMITED`, header `Retry-After`): start 20/min; callback, session e complete 60/min (IP e usuário) |
| 503 | webhook/cron sem segredo configurado em produção; OAuth da Meta sem `META_APP_ID`/`META_APP_SECRET`/redirect válido (`META_OAUTH_NOT_CONFIGURED`) |
