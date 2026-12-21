# OAuth oficial da Meta (Instagram Professional + Páginas do Facebook)

Fluxo de conexão **multi-usuário** em que cada usuário do Comentou autoriza o app da Meta na
própria conta, escolhe quais Páginas do Facebook e contas Instagram Professional deseja
conectar e volta para o front sem colar token manualmente. O modo manual (token colado) continua
disponível como opção secundária **“Conexão manual (avançado)”**.

- Diálogo: **Facebook Login for Business** com `config_id` (`META_LOGIN_CONFIG_ID`) e/ou escopos
  (`META_OAUTH_SCOPES` como fallback), compatível com os casos de uso **“Gerenciar mensagens e
  conteúdo no Instagram”** (Unified Login / Instagram API) e **“Gerenciar tudo na sua Página”**
  (Páginas + Messenger opcional).
- Tokens: trocados **no servidor** (`code` → token utilizável; `fb_exchange_token` é opcional),
  nunca passam pelo navegador, são criptografados com AES-256-GCM (`encryptToken`) e nunca são
  retornados pela API nem registrados em log.
- **Instagram API with Unified Login:** o `config_id` é do Facebook Login for Business e a troca
  do `code` pode devolver um **Business Integration System User Access Token** (não expira). O
  Comentou **não depende de `fb_exchange_token`**: se o token já vier sem expiração (`expires_in`
  ausente/0) ele é usado direto; se `fb_exchange_token` falhar, o fluxo segue com o token
  original do `code` (nunca aborta por causa do exchange). A descoberta principal das contas
  Instagram é `GET /me/assigned_instagram_accounts?fields=id,username,name` (paginado), com
  `/me/accounts` (Páginas + IG vinculado) e `/me/instagram_accounts` como fallback.
- Contas criadas no mesmo formato do modo manual (`tb_socialAccounts`), então `health-check`,
  webhook `/api/v1/social-accounts/webhooks/meta` e o worker da fila funcionam sem alteração.
- **Posts recentes e link do post:** com o token da conta (Unified Login/Facebook), os endpoints
  `GET /social-accounts/:accountId/posts` e `POST /social-accounts/:accountId/resolve-post`
  permitem escolher posts recentes ou colar o link completo (`/p/`, `/reel/`, `/tv/` no Instagram;
  `/posts/`, `/permalink.php`, `/photo.php` no Facebook) e obter o ID externo usado pelo webhook.
  Detalhes, fallback de shortcode e limitações em [`META_GRAPH.md`](META_GRAPH.md) (§5.1).
- **Inscrição automática em webhooks (Unified Login):** ao criar/reconectar uma conta
  `INSTAGRAM` (OAuth `complete` ou criação manual), o servidor chama best-effort
  `POST /<versão>/{ig-user-id}/subscribed_apps` com `subscribed_fields=comments,messages` e o
  token no corpo (`application/x-www-form-urlencoded`, timeout 8s). Sucesso grava
  `metadata.webhookSubscribedAt` (ISO) e remove `metadata.webhookSubscriptionError`; falha grava
  `metadata.webhookSubscriptionError` sanitizado **sem** desfazer a conexão. Há também o botão
  **Reinscrever webhook** em `/contas` e o endpoint autenticado
  `POST /api/v1/social-accounts/:accountId/subscribe-webhook`.

> **Importante:** sem `META_APP_ID` + `META_APP_SECRET` (e um redirect URI válido) o OAuth fica
> **indisponível**: `POST /social-accounts/oauth/start` responde `503 META_OAUTH_NOT_CONFIGURED`,
> o botão principal do front aparece desabilitado e a página avisa para usar a **conexão manual
> (avançado)**. Sem `META_LOGIN_CONFIG_ID` o fluxo ainda funciona usando `META_OAUTH_SCOPES`
> (desde que as permissões estejam aprovadas no app). O modo manual nunca é removido.

## 1. Configuração no Meta for Developers — passo a passo

1. **Criar o app** em <https://developers.facebook.com/apps> com o tipo **Business** (empresa
   verificada). Anote **App ID** → `META_APP_ID` e **App Secret** → `META_APP_SECRET`.
2. **Adicionar os casos de uso** em *Casos de uso* (Use cases):
   - **Gerenciar mensagens e conteúdo no Instagram** — Unified Login / Instagram API para
     contas Instagram Professional. Permissões típicas (escopos recomendados):
     `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`.
   - **Gerenciar tudo na sua Página** — Pages / Facebook Login for Business. Permissões típicas:
     `pages_show_list`, `pages_read_engagement`, `pages_manage_engagement`, `pages_messaging`
     (e `business_management` para acesso via Business Manager).
   - Opcional: adicionar **Messenger** (página + `pages_messaging`/`pages_manage_metadata`) se
     quiser atender DMs do Messenger.
   > Os nomes dos casos de uso podem mudar no painel da Meta. O que importa é que o app tenha
   > permissões de Página e de Instagram Professional aprovadas e que o usuário que autoriza
   > seja **administrador da Página** e tenha o **Instagram vinculado** a ela (ou uma conta
   > Instagram Professional acessível via Unified Login).
3. **Adicionar o produto Facebook Login for Business** e criar uma **Configuration** (config_id):
   - Tipo de login: *Login for Business* (ou *General* para testes internos);
   - Marcar as permissões acima;
   - Token: *User access token* ou, no **Instagram API with Unified Login**, *Business
     Integration System User Access Token* (não expira). O Comentou aceita os dois: tenta
     `fb_exchange_token` apenas quando o token do `code` tem expiração e, se o exchange falhar,
     usa o token original sem abortar o OAuth.
   - Copiar o **Configuration ID** → `META_LOGIN_CONFIG_ID`. Com ele definido, o diálogo usa
     `config_id` e ignora `META_OAUTH_SCOPES`.
   - Alternativa sem Configuration: deixar `META_LOGIN_CONFIG_ID` vazio e usar
     `META_OAUTH_SCOPES` (lista separada por vírgula; padrão em `.env.example`).
4. **URIs de redirecionamento OAuth**: em *Facebook Login for Business → Configurações* (e na
   configuração do caso de uso, quando aplicável) cadastrar **exatamente** a URL de callback:
   - Produção: `https://<API_PUBLICA>/api/v1/social-accounts/oauth/callback`
     (ex.: `https://api.comentou.app.br/api/v1/social-accounts/oauth/callback`);
   - Desenvolvimento: `http://localhost:2222/api/v1/social-accounts/oauth/callback`.
   O valor precisa ser **idêntico** ao `META_OAUTH_REDIRECT_URI` da API (sem barra final, mesmo
   protocolo/host/porta) e ser **HTTPS em produção** (HTTP só é aceito em
   `localhost`/`127.0.0.1` em desenvolvimento). Se `META_OAUTH_REDIRECT_URI` não for definido, a API
   usa `PUBLIC_API_URL + /api/v1/social-accounts/oauth/callback`; em `PRODUCTION`, sem
   `META_OAUTH_REDIRECT_URI` e sem `PUBLIC_API_URL`, o redirect fica **vazio** e o OAuth fica
   **indisponível** (`enabled: false` / `503 META_OAUTH_NOT_CONFIGURED`) — nunca cai em
   `localhost`.
5. **App Secret**: copiar *Configurações → Básico → Chave secreta do app* para `META_APP_SECRET`
   (o mesmo segredo valida `x-hub-signature-256` do webhook).
6. **Webhook** (independente do OAuth, mas necessário para o produto funcionar): cadastrar
   `https://<API_PUBLICA>/api/v1/social-accounts/webhooks/meta` com o token `META_WEBHOOK_VERIFY_TOKEN` e assinar
   `comments`, `feed` e `mentions` (na Página e na conta Instagram vinculada). Detalhes em
   [`WEBHOOKS_E_FILA_FIFO.md`](WEBHOOKS_E_FILA_FIFO.md).
7. **Modo de desenvolvimento e App Review**:
   - Em modo *Development* (app não publicado), só contas com papel no app (Admin,
     Desenvolvedor, Testador) conseguem autorizar; é o suficiente para validar o fluxo.
   - Para usuários externos em produção, o app precisa estar em modo *Live*, com **App Review**
     aprovado para as permissões avançadas (`pages_show_list`, `pages_read_engagement`,
     `pages_manage_engagement`, `pages_messaging`, `business_management`,
     `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages` — as que a Meta
     exigir para o seu caso de uso) e, quando solicitado, **Verificação do Negócio**.
   - Revise também a *Política de Privacidade* e a URL de exclusão de dados no app.
8. **Variáveis de ambiente** na API (e deploy): ver tabela abaixo. **Nunca** versione segredos;
   `.env` não é versionado.

## 2. Variáveis de ambiente

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `META_APP_ID` | — | App ID do app da Meta. Obrigatório para habilitar o OAuth |
| `META_APP_SECRET` | — | App Secret: valida webhook e troca o `code` no servidor. Obrigatório para o OAuth |
| `META_LOGIN_CONFIG_ID` | — | Config ID do Login for Business / Unified Login. Quando presente, o diálogo usa `config_id` e não envia `scope` |
| `PUBLIC_API_URL` | `http://localhost:<PORT>` (dev) | Base pública HTTPS da API sem barra final. Em dev, use a URL HTTPS do túnel cloudflared apontando para o gateway local same-site (`npm run dev:gateway`, `npx cloudflared tunnel --url http://localhost:<GATEWAY_PORT>`) e abra o front por essa URL para o OAuth. Deriva `META_OAUTH_REDIRECT_URI` e a URL do webhook Meta. |
| `META_OAUTH_REDIRECT_URI` | `PUBLIC_API_URL` + `/api/v1/social-accounts/oauth/callback`; em dev, se ausente, `http://localhost:<PORT>/api/v1/social-accounts/oauth/callback`; em `PRODUCTION` fica **vazio** se `META_OAUTH_REDIRECT_URI`/`PUBLIC_API_URL` não existirem | Callback do OAuth (**não é o webhook**); deve ser idêntico ao cadastrado na Meta e **HTTPS em produção** (HTTP só em localhost/127.0.0.1 em dev). Redirect ausente/inválido desabilita o OAuth (`enabled: false`, `503` no start) — nunca gera URL com localhost em produção. |
| `META_OAUTH_SCOPES` | `pages_show_list,pages_read_engagement,pages_manage_engagement,pages_messaging,instagram_basic,instagram_manage_comments,instagram_manage_messages,business_management` | Escopos de fallback quando `META_LOGIN_CONFIG_ID` está vazio |
| `META_OAUTH_STATE_TTL_MS` | `600000` (10 min) | Validade do `state` assinado (CSRF) |
| `META_OAUTH_SESSION_TTL_MS` | `900000` (15 min) | Validade da sessão temporária de seleção de contas (`tb_oauthSessions`) |
| `META_WEBHOOK_VERIFY_TOKEN` | — | Token do GET de verificação do webhook (`hub.verify_token`) |

### Desenvolvimento com túnel cloudflared (API + gateway same-site)

O front **não** é exposto no túnel; a API continua em `PORT` (padrão `2222`) e o Vite em `5173`.
Para testar OAuth em dev com a URL HTTPS do `trycloudflare` sem enfraquecer o cookie
`HttpOnly; SameSite=Lax`:

1. `npm run dev` na API (`2222`) e no FRONT (Vite `5173`, proxy `/api → http://localhost:2222`).
2. `npm run dev:gateway` na API — gateway local em `http://localhost:<GATEWAY_PORT>` (exemplo
   configurável `3000`; `API_TARGET`/`FRONT_TARGET` opcionais) encaminhando `/api* → API` e o
   restante → Vite (headers, cookies, corpo cru, redirects e WebSocket/HMR preservados).
3. `npx cloudflared tunnel --url http://localhost:<GATEWAY_PORT>` → URL
   `https://xxxx.trycloudflare.com`.
4. `PUBLIC_API_URL=https://<algo>.trycloudflare.com` no `.env` da API (sem barra final). O
   callback derivado fica `${PUBLIC_API_URL}/api/v1/social-accounts/oauth/callback` e o webhook
   `${PUBLIC_API_URL}/api/v1/social-accounts/webhooks/meta`.
5. Abra o front pela URL do túnel (`https://<algo>.trycloudflare.com`) para front e API ficarem
   no mesmo origin — o cookie de nonce OAuth é emitido e exigido no mesmo site. Se abrir o front em
   `http://localhost:5173` com a API no túnel (cross-site), o cookie `SameSite=Lax` não cruza o
   fluxo; isso é uma limitação de dev (não alteramos a segurança do cookie em produção). Para o
   callback voltar ao mesmo origin, defina também `FRONT_URL=https://<algo>.trycloudflare.com`
   durante o teste.

Persistência: `JWT_KEY` persistente do `.env` assina o `state`; em dev, sem
`TOKEN_ENCRYPTION_KEY`, a chave AES-256-GCM é derivada de `JWT_KEY` (trocar `JWT_KEY` invalida
`state`/tokens derivados). A sessão OAuth pendente fica em `tb_oauthSessions` (MongoDB, TTL) e a
sessão do usuário no `localStorage` + MongoDB; reiniciar a API/gateway ou trocar a URL efêmera do
túnel não perde dados no banco, apenas o cookie/`localStorage` daquele origin (abra a nova URL e
faça login novamente).
| `META_GRAPH_VERSION` | `v21.0` | Versão usada no diálogo e na Graph API |
| `META_GRAPH_BASE_URL` | `https://graph.facebook.com` | Base da Graph API (o diálogo usa `https://www.facebook.com/<versão>/dialog/oauth`) |
| `TOKEN_ENCRYPTION_KEY` | derivada em dev | Chave AES-256-GCM dos tokens (sessão OAuth e `tb_socialAccounts`); obrigatória em produção |

`GET /api/v1/social-accounts/oauth/status` (autenticado) devolve
`{ enabled, hasConfigId, missing }` sem valores de segredo — o front usa `enabled` para
habilitar/desabilitar o botão principal. `enabled` só é `true` com `META_APP_ID`,
`META_APP_SECRET`, redirect URI válido (HTTPS em produção; HTTP localhost só em dev) e
`META_LOGIN_CONFIG_ID` ou `META_OAUTH_SCOPES`.

## 3. Fluxo ponta a ponta

```
Front (/contas)                  API Comentou                          Meta
   │ POST /oauth/start ──────────▶ gera state HMAC { userId, nonce, exp }
   │ (credentials: include)       │ grava cookie HttpOnly SameSite=Lax com o nonce
   │◀──── { url } + Set-Cookie ─── monta dialog/oauth (config_id ou scope)
   │ window.location.href = url ───────────────────────────────────────▶ login/autorização
   │                                                                      │
   │◀─ 302 /contas?oauth=... ◀──── callback (top-level GET envia o cookie Lax) ◀─┘
   │
   │ GET /oauth/callback?code&state (público)
   │                               │ apaga o cookie de nonce (single-use, sempre)
   │                               │ valida state (HMAC + expiração)
   │                               │ exige cookie e compara nonce em tempo constante
   │                               │ troca code → token utilizável (System User token sem
   │                               │ expiração OU token de usuário; fb_exchange opcional e
   │                               │ falha no exchange usa o token original do code)
   │                               │ GET /me/assigned_instagram_accounts (principal, paginado)
   │                               │ GET /me/accounts (Páginas + IG vinculado, se disponível)
   │                               │ GET /me/instagram_accounts (fallback legado tolerante)
   │                               │ GET /me?fields=client_business_id (opcional, tolerante)
   │                               │ grava tb_oauthSessions (TTL 15 min, tokens cifrados)
   │◀─ 302 /contas?oauth=<sessionId> (ou ?oauth=empty / ?oauth=error&reason=...)
   │
   │ GET /oauth/session/:id ──────▶ candidatos SEM tokens + limite/vagas
   │ POST /oauth/session/:id/complete { keys } ─▶ valida dono/plano
   │                               │ lock por usuário (tb_userLocks) + revalida conflito/limite
   │                               │ cria/reconecta tb_socialAccounts (token cifrado)
   │                               │ rollback + restaura sessão em qualquer falha (409/500)
   │                               │ libera lock; p/ cada INSTAGRAM: POST /{ig-id}/subscribed_apps
   │                               │   (best-effort, comments,messages) → metadata
   │                               │   webhookSubscribedAt ou webhookSubscriptionError
   │◀─ { connected, updated } (contas públicas, sem tokens)
   │ invalida ['social-accounts'], ['dashboard'], ['plan'] e limpa a query
```

- O `state` é assinado com `createOAuthState(userId)` (`helpers/oauthState.ts`): payload
  `{ userId, nonce, exp }` em base64url + HMAC-SHA256 com `JWT_KEY` (fallback de dev quando
  vazio; em produção `JWT_KEY` é obrigatório), comparação em tempo constante e expiração.
  O `nonce` é aleatório (32 bytes, uso único) e também fica em cookie
  `comentou_oauth_nonce` (`helpers/oauthCookie.ts`) com `HttpOnly`, `SameSite=Lax`,
  `Path=/api/v1/social-accounts/oauth`, `Max-Age` igual ao TTL do state e `Secure` em produção
  (em dev HTTP não leva `Secure`).
- O callback exige que o cookie exista e bata em tempo constante com o nonce do state; sem
  cookie ou com nonce divergente → `302` `?oauth=error&reason=invalid_state` **sem trocar o
  code**. O cookie é apagado (`Max-Age=0` + `Expires` no passado) em **toda** saída do callback
  (sucesso ou erro), garantindo uso único.
- O front chama `POST /oauth/start` com `credentials: 'include'` (`FRONT/src/lib/api.ts`) e a
  API responde CORS com `credentials: true` e origem refletida pelo callback existente
  (`src/server.ts`/`src/config/cors.ts`). O callback é navegação top-level GET da Meta, então o
  cookie `SameSite=Lax` é enviado. Front e API devem ser **same-site** (ex.: `comentou.app.br`
  e `api.comentou.app.br`, ou `localhost:5173`/`localhost:2222` em dev); se ficarem em sites
  diferentes, o navegador pode bloquear o cookie `Lax` no `start` cross-site.
- O callback é **público** porque a Meta redireciona o navegador sem header `Authorization`.
  A confiança vem do `state` assinado (identifica o usuário), do cookie de nonce (vínculo com o
  navegador) e da troca do `code` no servidor.
- Se o usuário negar (`error=access_denied`), o state/cookie for inválido/expirado, faltar
  `code`, o OAuth não estiver configurado ou a Meta falhar, a API responde `302` para
  `${APP_URL}/contas?oauth=error&reason=<motivo amigável>` — nunca detalhes técnicos. Os
  motivos passam por uma allowlist (`normalizeOAuthErrorReason`): `access_denied`,
  `invalid_state`, `missing_code`, `config`, `meta_error`, `server_error` (qualquer outro valor
  vira `meta_error`).
- Se a autorização não retornar nenhuma conta utilizável → `302` para
  `${APP_URL}/contas?oauth=empty`.
- Sucesso → `302` para `${APP_URL}/contas?oauth=<sessionId>`; o front abre o modal de seleção.

## 4. Descoberta e normalização de contas (`providers/metaOAuth.ts`)

### 4.1 Instagram API with Unified Login

No Unified Login, o `/me` representa o **system user** (não um usuário comum) e
`/me/accounts` pode vir vazio ou falhar sem permissões de Página. Por isso a fonte **principal**
de contas Instagram é:

1. `GET /<versão>/me/assigned_instagram_accounts?fields=id,username,name&limit=100`
   (paginado; segue `paging.next` somente se for do mesmo host/base configurado via
   allowlist, até 5 páginas). Para cada item: `platform='INSTAGRAM'`, `externalId=id`,
   `username = username || name || id`, `name = name || username || id` e o token é o
   **próprio System User token** (o mesmo token cobre várias contas IG compartilhadas). Erros
   viram `MetaOAuthError` com passo `list_assigned_instagram` (mensagem sem token).
2. Opcional e tolerante: `GET /<versão>/me?fields=client_business_id` para guardar
   `clientBusinessId` no metadata das contas vindas de `assigned_instagram_accounts` (falha →
   omitido).
3. Também consulta `GET /<versão>/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name}&limit=100`
   (Páginas + IG vinculado; paginação confiável igual acima). Se `/me/accounts` falhar mas
   `assigned_instagram_accounts` trouxer contas, o fluxo **continua** (Unified Login sem
   permissão de Página). Se `/me/accounts` falhar e não houver contas IG utilizáveis, o erro é
   propagado (`step='list_pages'`).
4. Fallback legado tolerante (`/me/instagram_accounts?fields=id,username,name,access_token&limit=100`):
   chamado apenas quando `assigned_instagram_accounts` não retorna contas; qualquer erro (rede,
   400, 404, endpoint inexistente) retorna lista vazia.
5. `normalizeMetaCandidates` gera candidatos únicos com chave `key = "<PLATFORM>:<externalId>"`.
   Páginas são processadas primeiro, então um IG vinculado a Página tem prioridade (token da
   Página + `pageId`) e não é duplicado pelo `assigned_instagram_accounts`.

| Plataforma | `externalId` | `username` / `name` | Token | `metadata` |
| --- | --- | --- | --- | --- |
| `FACEBOOK` | `page.id` | `page.name` | `page.access_token` | `{ source: 'oauth', oauth: true, pageId, pageName }` |
| `INSTAGRAM` (vinculado à Página) | `instagram_business_account.id` | `ig.username \|\| ig.name \|\| page.name` / `ig.name \|\| username \|\| page.name` | token da Página (ou do IG se presente) | `{ source: 'oauth', oauth: true, pageId: page.id, pageName: page.name, instagramBusinessId: ig.id }` |
| `INSTAGRAM` (Unified Login `/me/assigned_instagram_accounts`) | `ig.id` | `ig.username \|\| ig.name \|\| ig.id` / `ig.name \|\| username \|\| ig.id` | **System User token** (o token da descoberta) | `{ source: 'unified_login', oauth: true, instagramBusinessId: ig.id, clientBusinessId? }` |
| `INSTAGRAM` (fallback legado `/me/instagram_accounts`) | `ig.id` | `ig.username \|\| ig.name \|\| ig.id` / idem | `access_token` do item (obrigatório) | `{ source: 'oauth', oauth: true, pageId: null, pageName: null, instagramBusinessId: ig.id }` |

- Páginas sem `access_token` não viram candidato `FACEBOOK` (o respectivo IG ainda pode ser
  candidato se tiver token próprio).
- `username` é normalizado sem `@`; `tokenExpiresAt` é `null` quando o token não expira
  (System User token / resposta sem `expires_in`) ou a expiração calculada (~60 dias) quando a
  Meta informa `expires_in`.
- O token do `code` é trocado em `/oauth/access_token` (com `redirect_uri`); se a resposta não
  trouxer `expires_in` (ou `expires_in <= 0`), o Comentou **não chama** `fb_exchange_token` e usa
  o token direto. Se chamar e o `fb_exchange_token` falhar, segue com o token original do `code`
  (o callback não aborta). `exchangeForLongLivedToken` continua exportado para o fluxo clássico e
  testes.
- Erros da Graph API viram `MetaOAuthError { message amigável, step, httpStatus, metaCode }` —
  a mensagem **nunca** contém URL, `client_secret`, `code` ou token.

### 4.2 Inscrição em webhooks da conta Instagram (`subscribed_apps`)

Depois de gravar (criar/reconectar) contas `INSTAGRAM` — no `complete` OAuth e na criação manual
(`POST /social-accounts`) — o servidor chama **best-effort**:

```
POST https://graph.facebook.com/<META_GRAPH_VERSION>/{ig-user-id}/subscribed_apps
Content-Type: application/x-www-form-urlencoded

subscribed_fields=comments,messages&access_token=<token da conta>
```

- `subscribeInstagramWebhooks({ accountId, accessToken, fields?, fetchImpl?, baseUrl?, version? })`
  em `providers/metaOAuth.ts`: token SOMENTE no corpo (nunca na URL/log/erro), campos default
  `comments,messages`, timeout de 8s; falha/`success !== true` vira `MetaOAuthError` com passo
  `subscribe_webhooks` e mensagem sanitizada.
- `socialAccountWebhookService.ts` (`subscribeInstagramWebhooksBestEffort`) faz o merge da
  metadata: sucesso grava `webhookSubscribedAt` (ISO) e remove `webhookSubscriptionError`; falha
  mantém os outros campos e grava `webhookSubscriptionError` (mensagem sanitizada). Em nenhum
  caso a falha desfaz a conta ou a conexão OAuth; outros campos de `metadata` são preservados
  (`$set` apenas de `metadata`).
- No `complete`, o lock por usuário é liberado antes da inscrição (não bloqueia outras operações
  de conta); as contas `INSTAGRAM` são inscritas em paralelo (pior caso ~8s de timeout).
- Endpoint manual de reinscrição: `POST /api/v1/social-accounts/:accountId/subscribe-webhook`
  (autenticado + `socialAccounts`): exige dono, `platform='INSTAGRAM'` e token descriptografável
  válido; chama a mesma rotina, atualiza `metadata` e responde `{ account, ok: true, detail }`.
  Erros: `400 WEBHOOK_SUBSCRIPTION_UNSUPPORTED` (não-Instagram), `422 INSTAGRAM_TOKEN_INVALID`
  (token ausente/ilegível), `502 WEBHOOK_SUBSCRIPTION_FAILED` (Meta recusou/indisponível, com
  `account` e metadata de erro persistida). No front (`/contas`), o card da conta Instagram tem
  o botão **Reinscrever webhook** (ícone `Webhook`).

## 5. Modelo de dados — `tb_oauthSessions`

| Campo | Tipo | Observação |
| --- | --- | --- |
| `id` | uuid | id da sessão devolvido no redirect (`?oauth=<id>`) |
| `userId` | string | dono do `state` que iniciou o OAuth |
| `provider` | `'meta'` | provedor |
| `candidates[]` | array | `key`, `platform` (`INSTAGRAM`/`FACEBOOK`), `externalId`, `username`, `name`, `pageId`, `pageName`, `accessTokenEnc` (**AES-256-GCM**), `tokenExpiresAt`, `metadata` |
| `expiresAt` | Date | TTL curto (`META_OAUTH_SESSION_TTL_MS`, padrão 15 min) |
| `createdAt` / `updatedAt` | Date | timestamps |

- Índice TTL em `{ expiresAt: 1 }` com `expireAfterSeconds: 0` (o MongoDB remove expiradas; a
  API também valida `expiresAt` em toda leitura).
- Tokens dos candidatos são criptografados já na criação da sessão com `encryptToken`; nunca
  são persistidos em texto puro nem devolvidos ao front.
- A sessão é de **uso único**: `complete` faz claim atômico com `findOneAndDelete` filtrando
  dono e `expiresAt > agora`; `DELETE` também remove. Se qualquer falha acontecer no `complete`
  (chave inválida, conflito, limite, lock ocupado, rollback por erro de gravação ou erro
  inesperado), a sessão é **restaurada** com os mesmos candidatos/tokens criptografados/
  `expiresAt` para o usuário tentar novamente ou ajustar a seleção sem refazer o login na Meta.

### `tb_userLocks` — lock atômico por usuário

| Campo | Tipo | Observação |
| --- | --- | --- |
| `_id` | string | `userId` (um lock por usuário) |
| `token` | string | aleatório por aquisição; só quem tem o token libera (`deleteOne({ _id, token })`) |
| `expiresAt` | Date | TTL curto de 15s (`USER_LOCK_TTL_MS`) com índice TTL (`expireAfterSeconds: 0`) |

- Aquisição: insert atômico de `{ _id: userId, token, expiresAt }`; se já existir (E11000),
  tenta assumir somente quando `expiresAt <= agora` via `findOneAndUpdate` condicional; se
  continuar ocupado após retries curtos (4 tentativas × 120ms) retorna `null` → `409
  ACCOUNT_OPERATION_IN_PROGRESS` amigável.
- Uso: `complete` OAuth (da releitura das contas + `checkAccountQuota` até o fim das gravações)
  e `POST /social-accounts` (criação manual: quota + duplicidade + create). Isso elimina o
  check-then-act que permitiria OAuth + manual (ou dois OAuth) estourarem
  `maxSocialAccounts`. Admin também adquire o lock (é barato), mas continua sem limite.
- Liberação: sempre no `finally`, somente com o token da própria aquisição e idempotente; erro
  ao liberar é logado sem mascarar o erro original e o TTL curto expira o lock. Há apenas um
  lock por usuário e nenhuma chamada de rede externa dentro dele, então não há deadlock.

## 6. Rotas

Todas em `/api/v1/social-accounts/oauth` (detalhes no [`API_REFERENCE.md`](API_REFERENCE.md)):

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/oauth/status` | autenticado + recurso `socialAccounts` | `{ enabled, hasConfigId, missing }` (config completa: App ID, App Secret, redirect válido, config_id/escopos) |
| POST | `/oauth/start` | autenticado + recurso `socialAccounts` (rate limit 20/min por IP e por usuário) | gera state + nonce, grava o cookie HttpOnly do nonce e retorna `{ url }` do diálogo; `503 META_OAUTH_NOT_CONFIGURED` se faltar configuração (inclusive redirect inválido/ausente em produção) |
| GET | `/oauth/callback` | **público** (rate limit 60/min por IP) | apaga o cookie de nonce; valida state + cookie; troca code/token; descobre contas e redireciona para o front |
| GET | `/oauth/session/:sessionId` | autenticado (dono) + rate limit 60/min (IP e usuário) | `{ id, provider, expiresAt, candidates, limit, currentCount, availableSlots }`; candidatos sem tokens |
| POST | `/oauth/session/:sessionId/complete` | autenticado (dono) + rate limit 60/min (IP e usuário) | body `{ keys: string[] }` (chaves `PLATFORM:externalId`); lock por usuário, validação/planejamento completos, rollback em falha; retorna `{ connected, updated }` |
| DELETE | `/oauth/session/:sessionId` | autenticado (dono) | cancela a sessão `{ id, canceled: true }` |
| POST | `/social-accounts/:accountId/subscribe-webhook` | autenticado (dono) + `socialAccounts` | reinscreve conta `INSTAGRAM` em `subscribed_apps` (`comments,messages`); atualiza metadata e retorna `{ account, ok, detail? }`; `400`/`422`/`502` sanitizados |

Candidato público (`GET session`):

```json
{
  "id": "INSTAGRAM:17841400000000000",
  "platform": "INSTAGRAM",
  "externalId": "17841400000000000",
  "username": "lojadaana",
  "name": "Loja da Ana",
  "pageId": "123456789",
  "metadata": {
    "source": "oauth",
    "oauth": true,
    "pageId": "123456789",
    "pageName": "Loja da Ana",
    "instagramBusinessId": "17841400000000000"
  },
  "alreadyConnected": false,
  "existingAccountId": null,
  "available": true
}
```

- `alreadyConnected: true` + `existingAccountId`: o próprio usuário já tem a conta (o complete
  reconecta e atualiza token/username/saúde). Não consome vaga do limite.
- `available: false`: a conta já pertence a **outro** usuário (o front desabilita o checkbox; o
  complete rejeita com `409 ACCOUNT_ALREADY_CONNECTED`).
- `metadata` é filtrado por allowlist (`source`, `oauth`, `pageId`, `pageName`,
  `instagramBusinessId`) — nenhum segredo sai na resposta.

### Regras do `complete`

1. `keys` precisa ser array não vazio de strings (deduplicado, máximo 100). Chave
   desconhecida → `400 OAUTH_INVALID_SELECTION` (sessão restaurada, nada é gravado).
2. Sessão inexistente/de outro usuário → `404 OAUTH_SESSION_NOT_FOUND`; expirada →
   `410 OAUTH_SESSION_EXPIRED` (sessão expirada é apagada).
3. O claim da sessão é atômico (`findOneAndDelete` com dono + `expiresAt > agora`); qualquer
   falha posterior restaura a sessão (re-inserção com os mesmos candidatos/tokens cifrados/
   `expiresAt`), então o usuário pode tentar de novo ou ajustar a seleção.
4. **Lock por usuário** (`tb_userLocks`): adquirido antes de reler as contas e mantido até o
   fim das gravações. Se outra operação do mesmo usuário estiver em andamento →
   `409 ACCOUNT_OPERATION_IN_PROGRESS` (sessão restaurada) — tente novamente em instantes.
5. **Planejamento completo antes de gravar** (dentro do lock): relê as contas existentes,
   separa reconexões de contas novas (`planOAuthSelection`), detecta conflito com conta de
   **outro** usuário (`409 ACCOUNT_ALREADY_CONNECTED`, nada é gravado), valida o limite do
   plano (`plan.newKeys.length`; admin sem limite) e faz o `decryptToken` de **todos** os
   selecionados antes de qualquer escrita.
6. Limite do plano (`access.maxSocialAccounts`; admin sem limite): conta apenas as selecionadas
   que ainda **não** existem para o usuário. Se exceder → `403 ACCOUNT_LIMIT_REACHED` com
   `{ limit, current, available }` e mensagem indicando quantas ainda pode conectar; nada é
   criado e a sessão é restaurada para ajustar a seleção.
7. Execução com **rollback**: para cada selecionada:
   - já existe conta do usuário com `(platform, externalId)` → reconexão: tira snapshot completo
     da conta antes de alterar; atualiza `accessTokenEnc`, `username`, `tokenExpiresAt`,
     `metadata`, `healthStatus: 'connected'`, `lastError: null`, `lastCheckedAt` (preserva `id`,
     `isActive`, automações e histórico);
   - não existe → cria `tb_socialAccounts` com `id` uuid pré-gerado (`userId`, `platform`,
     `externalId`, `username`, `accessTokenEnc`, `tokenExpiresAt`, `metadata`, `isActive: true`,
     `healthStatus: 'connected'`).
   Se qualquer gravação falhar (inclusive `E11000` de corrida do índice único
   `(platform, externalId)` com OAuth de outro usuário), as contas criadas nesta requisição
   são deletadas, as atualizadas são restauradas dos snapshots (ordem inversa), a sessão é
   restaurada e a resposta é `409 ACCOUNT_ALREADY_CONNECTED` (duplicidade/conflito) ou `500`
   genérico (erro inesperado) — **nunca há criação parcial nem 200 com conflito**. Os erros de
   rollback são logados sem dados sensíveis.
8. Resposta: `{ connected: [contas públicas], updated: [contas públicas] }` — sempre via
   `toPublicAccount`, sem tokens. O antigo campo `skipped` foi removido: conflitos falham a
   seleção inteira com `409` e rollback (o front refaz a leitura da sessão para refletir
   `available`/`availableSlots`).

## 7. Segurança

- **CSRF/state + vínculo com o navegador**: o state é HMAC-SHA256 sobre payload base64url com
  `userId`, `nonce` aleatório de uso único (32 bytes) e `exp`; comparação em tempo constante
  (`crypto.timingSafeEqual`); validade `META_OAUTH_STATE_TTL_MS`. O `nonce` também é gravado em
  cookie `comentou_oauth_nonce` com `HttpOnly`, `SameSite=Lax`,
  `Path=/api/v1/social-accounts/oauth`, `Max-Age` igual ao TTL do state e `Secure` em produção
  (em dev HTTP não leva `Secure`). O callback público exige o cookie e compara o nonce com o do
  state em tempo constante: sem cookie ou divergente → redirect `invalid_state` sem trocar o
  `code`. O cookie é apagado (`Max-Age=0` + `Expires` no passado) em **toda** saída do callback
  (sucesso ou erro), garantindo uso único. State inválido/adulterado/expirado ou ausente →
  `invalid_state`.
- **CORS com credenciais**: `cors({ origin: corsOriginCallback, credentials: true })` com o
  callback de origem já existente (allowlist); o front envia `credentials: 'include'` em
  `request()` para o cookie ser armazenado no `start` cross-origin (`VITE_API_URL`). O callback
  é navegação top-level GET da Meta (cookie `SameSite=Lax` enviado).
- **Sem confiança em dados do query**: do callback só são lidos `code`, `state` e `error`;
  `error_description` nunca é repassado ao front nem logado. O motivo do redirect passa por
  allowlist (`normalizeOAuthErrorReason`).
- **Tokens em repouso**: AES-256-GCM (`TOKEN_ENCRYPTION_KEY`) tanto em `tb_oauthSessions` quanto
  em `tb_socialAccounts`; `accessToken`/`accessTokenEnc` nunca aparecem em respostas (listagem,
  sessão, complete, exportação, LGPD) e nunca são logados.
- **Logs**: falhas de OAuth registram apenas `step`, `httpStatus` e `metaCode` (ou nome/código do
  erro), nunca URL, `code`, `client_secret` ou token.
- **Ownership**: `session`, `complete` e `cancel` filtram por `{ id, userId }` — um usuário não
  lê nem completa sessão de outro (resposta 404).
- **Uso único**: claim atômico `findOneAndDelete` no `complete`; `delete` no `cancel` e na
  expiração; TTL no MongoDB; restauração da sessão em falha (para nova tentativa/ajuste).
- **Atomicidade e concorrência**: lock atômico por usuário em `tb_userLocks` (TTL 15s, token de
  posse, liberado no `finally` somente pelo dono, com retry curto/`409`) serializa `complete`
  OAuth e `POST /social-accounts` ao redor de `checkAccountQuota` + gravação, impedindo estouro
  de `maxSocialAccounts` por check-then-act. O `complete` valida/planeja tudo antes de gravar
  (inclusive decrypt de todos os tokens), tira snapshots das contas atualizadas e, em qualquer
  erro de gravação (incluindo `E11000`), faz rollback (deleta criadas, restaura snapshots),
  restaura a sessão e responde `409` (conflito/duplicidade) ou `500` (erro inesperado) — sem
  criação parcial.
- **Rate limit**: `POST /oauth/start` 20/min (IP e usuário); `GET /oauth/callback` 60/min por
  IP; `GET /oauth/session/:sessionId` e `POST .../complete` 60/min por IP e por usuário
  autenticado (`userScoped`). Em memória, por processo; `429 RATE_LIMITED` com `Retry-After`.
- **Paginação**: `paging.next` de `/me/accounts` só é seguido se tiver a mesma origem da
  `META_GRAPH_BASE_URL` (evita vazar `access_token` para outro host).
- **Erros amigáveis**: mensagens de `MetaOAuthError` são fixas e genéricas; o front recebe
  apenas `?oauth=error&reason=<motivo>` da allowlist.

## 8. Compatibilidade com o restante do sistema

- `tb_socialAccounts` continua com `platform`, `externalId` (IG Business ID para Instagram;
  Page ID para Facebook), `username`, `accessTokenEnc`, `metadata` contendo
  `instagramBusinessId`/`pageId`/`source: 'oauth'`/`oauth: true`.
- `POST /social-accounts/:id/health-check`, o webhook `/api/v1/social-accounts/webhooks/meta` (roteamento por
  `(platform, externalId)`) e o worker da fila funcionam sem mudança; o loop guard usa
  `metadata.instagramBusinessId`, preenchido pelo OAuth.
- A criação manual (`POST /social-accounts`) compartilha a mesma regra de limite
  (`checkAccountQuota` em `socialAccountService.ts`) e o mesmo lock por usuário
  (`acquireUserLock`), mantendo o comportamento anterior (duplicidade → 409, limite → 403
  `ACCOUNT_LIMIT_REACHED`, lock ocupado → 409 `ACCOUNT_OPERATION_IN_PROGRESS`).

## 9. Arquivos relacionados

| Arquivo | Papel |
| --- | --- |
| `src/config/env.ts` / `.env.example` | variáveis `META_APP_ID`, `META_LOGIN_CONFIG_ID`, `META_OAUTH_REDIRECT_URI`, `META_OAUTH_SCOPES`, `META_OAUTH_STATE_TTL_MS`, `META_OAUTH_SESSION_TTL_MS` |
| `src/helpers/oauthState.ts` | `createOAuthState` / `signOAuthState` / `verifyOAuthState` (HMAC-SHA256, nonce, expiração, timing-safe) e allowlist `normalizeOAuthErrorReason` |
| `src/helpers/oauthCookie.ts` | cookie HttpOnly do nonce (`serializeOAuthNonceCookie`, `clearOAuthNonceCookie`, `readCookie`, `oauthNonceMatches`) |
| `src/config/cors.ts` / `src/server.ts` | CORS com `credentials: true` e callback de origem existente |
| `src/middleware/rateLimit.middleware.ts` | rate limit em memória com opção `userScoped` (IP e usuário) |
| `src/providers/metaOAuth.ts` | URL do diálogo, status/validação de redirect HTTPS, troca de code/token utilizável (System User token ou `fb_exchange` opcional), `/me/assigned_instagram_accounts`, `/me/accounts`, `/me/instagram_accounts`, `client_business_id`, `subscribeInstagramWebhooks` (`/{ig-id}/subscribed_apps`), normalização |
| `src/modules/socialAccounts/socialAccountWebhookService.ts` | `subscribeInstagramWebhooksBestEffort`: chamada best-effort + merge de metadata (`webhookSubscribedAt` / `webhookSubscriptionError`) sem lançar |
| `src/domains/schemas/tb_oauthSessions.ts` | sessão temporária com tokens criptografados e índice TTL |
| `src/domains/schemas/tb_userLocks.ts` | lock atômico por usuário (`_id = userId`, `token`, `expiresAt` TTL) |
| `src/modules/socialAccounts/socialAccountOAuthController.ts` | status, start (state+cookie), callback (state+cookie), session, complete (lock/planejamento/rollback + inscrição best-effort em webhooks das contas IG), cancel |
| `src/modules/socialAccounts/socialAccountService.ts` | projeção pública, limite (`checkAccountQuota`), planejamento puro (`planOAuthSelection`), snapshot/rollback |
| `src/modules/socialAccounts/userLockService.ts` | aquisição/liberação do lock por usuário (`acquireUserLock`) |
| `src/modules/socialAccounts/socialAccountRouter.ts` | callback público + rotas autenticadas com rate limits |
| `src/modules/socialAccounts/socialAccountController.ts` | criação manual sob o lock por usuário (+ inscrição best-effort em webhooks de conta IG), `subscribeWebhook` |
| `tests/oauth.test.ts` | testes de state/nonce/cookie, allowlist, redirect HTTPS, URL, normalização, trocas de token (fetch fake), Unified Login (`assigned_instagram_accounts` paginado + `client_business_id` + dedupe com Página + System User token sem `fb_exchange` e fallback quando exchange falha), paginação, plano e snapshot de rollback |
| `FRONT/src/pages/Accounts.tsx` | botão principal (também no limite, para reconexão), modal de seleção, toasts, retorno `?oauth=` e tratamento de erro |
| `FRONT/src/lib/api.ts` / `FRONT/src/types.ts` | `credentials: 'include'`, `oauthStatus`, `oauthStart`, `oauthSession`, `oauthComplete`, `oauthCancel` e tipos |

## 10. Testes e limitações

- Coberto por testes unitários (`npm test` em `API/`, 51 testes no total; ver `tests/oauth.test.ts`):
  `oauthState` (válido, adulterado, expirado, segredo errado, formato inválido),
  `createOAuthState` (nonce/TTL), cookie de nonce, allowlist de motivos,
  `isValidOAuthRedirectUri`/`getMetaOAuthStatus`, `buildOAuthUrl` (`config_id` vs `scope`),
  `normalizeMetaCandidates`, `exchangeCodeForToken`, `exchangeForLongLivedToken`,
  `exchangeCodeForUsableToken` (System User sem expiração não chama `fb_exchange`; exchange com
  sucesso; falha no exchange usa token original), `fetchAssignedInstagramAccounts` (paginação
  confiável + allowlist de host + erro sanitizado), `discoverMetaAssets` (assigned como fonte
  principal, `client_business_id`, dedupe com IG vinculado à Página, `/me/accounts` falhando sem
  quebrar o Unified Login, fallback legado tolerante), paginação, `planOAuthSelection`,
  `toRestorableSnapshot`, `lockExpiresAt` e `subscribeInstagramWebhooks` (POST form-urlencoded
  com `subscribed_fields`/`access_token` no corpo, token fora da URL, `fields` customizado,
  `success:false`, erro da Meta sanitizado sem token e falha de rede) — os de rede usam `fetch`
  injetado.
- **Não testado contra a Meta real** nesta entrega: a autorização no diálogo, as permissões do
  app, `assigned_instagram_accounts`/`client_business_id` reais e a revogação/expiração de
  tokens dependem do app Meta configurado e aprovado. O cookie em navegador real entre domínios
  distintos também depende de front e API serem same-site; valide no ambiente de deploy
  (idealmente subdomínios do mesmo domínio, HTTPS) antes de publicar.
- Os testes unitários não sobem MongoDB: a aquisição real do lock em `tb_userLocks`, o claim
  atômico da sessão e o rollback de contas são exercitados via helpers puros e devem ser
  validados em teste de integração/homologação com banco real.
- O fluxo não cobre Instagram Basic Display (não permite comentários/DMs) nem login nativo do
  Instagram fora do Facebook Login for Business. Para Instagram sem Página vinculada, o
  candidato vem de `assigned_instagram_accounts` (Unified Login) ou do fallback legado
  `/me/instagram_accounts`.

## 11. Solução de problemas

| Sintoma | Causa provável / ação |
| --- | --- |
| Botão “Conectar com Instagram/Facebook” desabilitado e aviso de indisponibilidade | `GET /oauth/status` retornou `enabled: false` — faltam `META_APP_ID`, `META_APP_SECRET` ou redirect URI válido (`META_OAUTH_REDIRECT_URI`/`PUBLIC_API_URL`; em produção precisa ser HTTPS e não cai em localhost); ver `missing` na resposta. Use a conexão manual ou configure o `.env` e reinicie a API |
| `POST /oauth/start` → `503 META_OAUTH_NOT_CONFIGURED` | mesma causa acima (API sem env de OAuth ou redirect ausente/inválido em produção) |
| Retorno `?oauth=error&reason=invalid_state` | `state` expirado (`META_OAUTH_STATE_TTL_MS`), adulterado, `JWT_KEY` diferente entre start e callback (instâncias com segredos distintos), **cookie `comentou_oauth_nonce` ausente** (outro navegador, cookie bloqueado, front/API cross-site) ou nonce divergente. Refazer a conexão no mesmo navegador; em produção garantir front/API same-site e HTTPS |
| `Set-Cookie` do nonce não aparece no navegador após `POST /oauth/start` | CORS sem `credentials: true` na API, front sem `credentials: 'include'`, ou front/API em sites diferentes bloqueando cookie `SameSite=Lax`. Conferir `server.ts`/`cors.ts` e `FRONT/src/lib/api.ts` |
| Retorno `?oauth=empty` | Nenhuma conta utilizável: `assigned_instagram_accounts` e `/me/accounts` vieram vazios (permissões `instagram_basic`/`instagram_manage_comments`/`instagram_manage_messages`/`pages_show_list` não concedidas no `config_id`/escopos ou nenhuma conta IG atribuída ao system user/Página) |
| Retorno `?oauth=error&reason=meta_error` | Redirect URI diferente do cadastrado, App Secret incorreto, `code` já usado/expirado ou permissão negada. Conferir logs da API (`[oauth] callback falhou em <step>`) e o painel da Meta |
| `403 ACCOUNT_LIMIT_REACHED` no complete | Seleção tem mais contas novas do que as vagas do plano (`available`). A sessão é restaurada e o front refaz a leitura: desmarque contas ou faça upgrade |
| `409 ACCOUNT_ALREADY_CONNECTED` no complete | Conta já conectada em outro usuário do Comentou (inclusive corrida no índice único). Rollback + sessão restaurada; o front refaz a leitura e a conta aparece como “Indisponível” — desmarque-a e tente de novo |
| `409 ACCOUNT_OPERATION_IN_PROGRESS` (complete ou criação manual) | Outra operação de contas do mesmo usuário está em andamento (lock `tb_userLocks` ocupado). A sessão é restaurada; aguarde alguns segundos e tente novamente |
| `500` genérico no complete | Erro inesperado durante a gravação: a API faz rollback (sem criação parcial), restaura a sessão e loga só nome/código do erro. O front fecha o fluxo por segurança; iniciar a conexão novamente |
| `410 OAUTH_SESSION_EXPIRED` / `404 OAUTH_SESSION_NOT_FOUND` | Sessão passou de `META_OAUTH_SESSION_TTL_MS`, já foi concluída/cancelada ou é de outro usuário. Inicie novamente |
| `429 RATE_LIMITED` | Muitas requisições de OAuth em pouco tempo (start 20/min; callback/session/complete 60/min por IP e usuário). Aguardar o `Retry-After` |
| Conta conecta mas health-check/webhook não funcionam | Confirme que o webhook está assinado nos campos certos e que o app tem as permissões aprovadas; tokens de Página só funcionam para a Página/IG vinculado autorizado. Para conta `INSTAGRAM` (Unified Login), use **Reinscrever webhook** no card ou `POST /social-accounts/:accountId/subscribe-webhook` e confira `metadata.webhookSubscriptionError`/`metadata.webhookSubscribedAt` |
| `metadata.webhookSubscriptionError` preenchido após conectar | A Meta recusou `POST /{ig-user-id}/subscribed_apps` (permissão/token/instabilidade). A conta continua conectada; corrija permissões/token e clique em **Reinscrever webhook** (o sucesso limpa o erro e grava `webhookSubscribedAt`) |
