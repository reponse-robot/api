# Integração oficial com a Meta (Instagram/Facebook)

O Comentou usa **somente APIs oficiais da Meta**:

- **Webhooks** (`/social-accounts/webhooks/meta`) para receber comentários e menções de contas Instagram
  Professional e Páginas do Facebook.
- **Graph API** (`https://graph.facebook.com/<versão>`) para responder comentários em público
  e enviar a DM privada (private reply).

Não há scraping, automação de navegador nem uso de senha do Instagram/Facebook. O TikTok está no
roadmap como beta (`tiktokBeta`): a API já aceita o registro da plataforma com a regra de plano,
mas a criação de conta TikTok é bloqueada com aviso de beta até a integração oficial existir.

## 1. Provider (`src/providers/metaGraph.ts`)

Funções exportadas:

| Função | Chamada Graph API | Uso |
| --- | --- | --- |
| `replyToComment({ account, commentId, message })` | Instagram: `POST /{commentId}/replies`; Facebook: `POST /{commentId}/comments` | resposta pública |
| `sendDirectMessage({ account, commentId, recipientId, message })` | `POST /{externalId}/messages` com `recipient: { comment_id }` (ou `{ id }`) | DM privada disparada pelo comentário |
| `checkAccountHealth(account)` | `GET /{externalId}?fields=id,username,name` | health check da conta |
| `isTokenError(error)` | — | `true` para códigos Meta `190` e `102` (token inválido/expirado) |

Configuração:

- `META_GRAPH_VERSION` (padrão `v21.0`) compõe a URL com `META_GRAPH_BASE_URL` (padrão
  `https://graph.facebook.com`).
- Timeout: 15s em POST, 10s em GET (`AbortSignal.timeout`).
- Erros da Graph API viram `MetaGraphError { status, metaCode, message }`.

## 2. Modo simulado e desenvolvimento

`resolveToken(account)` decide entre chamada real e simulação.

**Em produção não existe simulação silenciosa.** `metadata.mock === true`,
`META_GRAPH_ENABLED=false`, token que não descriptografa (ex.: chave rotacionada) ou token
vazio/`dev-*` lançam `MetaGraphError(503)` — o worker não grava `SENT` falso nem consome cota
e o item segue para retry/falha. O `health-check` retorna `ok: false` com o motivo.

**Somente em desenvolvimento** (`isProduction === false`):

- `metadata.mock === true` → simulado.
- `META_GRAPH_ENABLED=false` → simulado.
- Token vazio, ilegível (falha ao descriptografar) ou começando com `dev-` → simulado.
- Caso contrário → chamada real com o token descriptografado.

No modo simulado:

- `replyToComment` retorna `{ id: 'sim-reply-<commentId>', simulated: true }`;
- `sendDirectMessage` retorna `{ id: 'sim-dm-<recipientId>', simulated: true }`;
- `checkAccountHealth` retorna `{ ok: true, detail: 'Token simulado (desenvolvimento).' }`.

Isso permite testar toda a fila FIFO, cota, spintax, links e logs sem um app Meta aprovado.

## 3. Armazenamento e criptografia de tokens

- Tokens são criptografados em `src/helpers/crypto.ts` com **AES-256-GCM**:
  formato `v1:<iv base64>:<tag base64>:<ciphertext base64>`.
- Chave: `TOKEN_ENCRYPTION_KEY` (64 hex ou base64 de 32 bytes). Em produção é obrigatória
  (erro no primeiro uso se ausente). Em desenvolvimento, é derivada de
  `sha256('comentou-dev-key:' + JWT_KEY)`.
- Campos: `accessTokenEnc` e `refreshTokenEnc` em `tb_socialAccounts`.
- Tokens **nunca** são devolvidos pela API (listagem, exportação e bundle LGPD os removem) e
  nunca são registrados em log.

## 4. Vínculo entre conta social e eventos

- Ao cadastrar uma conta, o usuário informa `platform`, `externalId` (ID da conta profissional
  Instagram ou ID da Página do Facebook), `username` e `accessToken`.
- Para Instagram, `metadata.instagramBusinessId` pode ser informado; o worker usa tanto
  `externalId` quanto esse ID no **loop guard** (não responde a comentários da própria conta).
- O webhook da Meta traz `entry[].id` = `externalId`; o worker localiza a conta por
  `(platform, externalId)` com `isActive: true`.

## 5. Saúde da conta

`POST /social-accounts/:accountId/health-check` consulta a Graph API e atualiza:

- `healthStatus`: `connected`, `needs_reconnect` ou `error`;
- `lastCheckedAt`, `lastError`.

Durante o processamento da fila, erros de token (códigos 190/102) também marcam a conta como
`needs_reconnect`; um envio bem-sucedido posterior restaura `connected` e limpa `lastError`.

## 5.1 Posts recentes e resolução de link do post (Instagram/Facebook)

Para a automação por post específico o usuário pode colar o link completo do post (ou escolher
um post recente), em vez de descobrir o ID externo usado pelo webhook (`value.media.id` no
Instagram, `value.post_id` no Facebook):

| Endpoint | Comportamento |
| --- | --- |
| `GET /api/v1/social-accounts/:accountId/posts?limit=25` | Instagram: `GET /<v>/{externalId}/media?fields=id,caption,media_type,permalink,thumbnail_url,timestamp`; Facebook: `GET /<v>/{externalId}/posts?fields=id,message,permalink_url,created_time`; `limit` 1..50; retorna `{ platform, posts: [{ id, caption, mediaType, permalink, thumbnailUrl, timestamp }] }` |
| `POST /api/v1/social-accounts/:accountId/resolve-post` | body `{ url }`; aceita ID puro (`matchedBy:'id'`) ou link completo; retorna `{ postId, matchedBy, permalink?, caption?, mediaType?, timestamp? }` |

Regras de resolução:

- **Instagram:** extrai o shortcode de `/p/<code>`, `/reel/<code>` e `/tv/<code>` (com/sem barra
  final/query, `instagram.com` e subdomínios). Estratégia principal: buscar os posts recentes
  (`/{ig-user-id}/media?fields=id,permalink,...&limit=100`, paginado até 2–3 páginas com
  allowlist de host) e casar o shortcode do `permalink` (`matchedBy:'permalink'`). Fallback
  documentado: converter shortcode → media ID pelo alfabeto base64 custom
  (`A-Z a-z 0-9 - _`, `id = id * 64 + index` com `BigInt`) e validar com
  `GET /{mediaId}?fields=id,permalink` (`matchedBy:'shortcode'`); se a validação falhar/404,
  `422 POST_NOT_FOUND` pedindo para usar o ID ou um post recente. O fallback de shortcode não é
  fonte oficial da Meta.
- **Facebook:** extrai de `/posts/<id>`, `/permalink.php?story_fbid=<postId>&id=<pageId>` e
  `/photo.php?fbid=<postId>`. Tenta casar por ID/permalink com
  `GET /{page-id}/posts?fields=id,message,permalink_url,created_time&limit=100`; se não casar
  (ou a listagem falhar por falta de permissão — o endpoint não quebra), usa o fallback:
  ID já com `_` é mantido; ID numérico curto é combinado como `<pageId>_<postId>` usando o `id`
  da URL (`permalink.php`) ou o `externalId` da conta (`matchedBy:'url'`).
  `/posts/...` sem permissão/usuário comum pode não estar disponível; a resposta é erro amigável
  (`400 INVALID_POST_URL` para link não reconhecido ou `422 POST_NOT_FOUND`).
- **Limitações:** posts de **anúncios dark** (dark ads/preview) e conteúdos que não aparecem em
  `/media`/`/posts` (ex.: sem permissão de Página, arquivados ou restritos) podem não ser
  listados; nesses casos use o ID do post/manual ou o link que case por fallback. Tokens nunca
  aparecem em resposta/log/erro; erros da Meta → `502 META_POSTS_FETCH_FAILED` com mensagem
  sanitizada (plataforma não suportada → `400 POSTS_PLATFORM_UNSUPPORTED`; token inválido →
  `422 SOCIAL_ACCOUNT_TOKEN_INVALID`).

No front (`/automacoes`), o modal troca o campo “ID do post” por **“Post específico
(opcional)”** (aceita link completo ou ID), com botão **Usar este link** (e resolução automática
ao sair do campo), preview do post identificado e seletor **“Selecionar dos últimos posts”**
(caption resumida + data + tipo). Falha na resolução não salva link cru como `postExternalId` e
mostra mensagem inline; falha ao carregar posts recentes mantém o campo manual disponível.

## 6. Permissões e configuração no app da Meta (produção)

O passo a passo completo (casos de uso “Gerenciar mensagens e conteúdo no Instagram” e
“Gerenciar tudo na sua Página”, Login for Business `config_id`, redirect URI, webhook, App
Review e variáveis) está em [`META_OAUTH.md`](META_OAUTH.md). Resumo:

1. Criar um app Business em developers.facebook.com com os casos de uso de Instagram
   Professional e Páginas do Facebook (+ Messenger opcional) e o produto Facebook Login for
   Business.
2. Configurar a URL de callback `https://<API>/api/v1/social-accounts/oauth/callback`
   (`META_OAUTH_REDIRECT_URI`, HTTPS obrigatório em produção — sem redirect válido o OAuth fica
   indisponível e nunca cai em localhost) e o Configuration ID (`META_LOGIN_CONFIG_ID`) ou os
   escopos de fallback (`META_OAUTH_SCOPES`).
3. Copiar App ID e App Secret para `META_APP_ID` e `META_APP_SECRET` (`META_APP_SECRET` também
   valida `x-hub-signature-256`).
4. Configurar o webhook `https://<API>/api/v1/social-accounts/webhooks/meta` com o mesmo `META_WEBHOOK_VERIFY_TOKEN` e
   assinar os campos `comments`, `feed` e `mentions`.
5. O usuário conecta as contas pelo botão **“Conectar com Instagram/Facebook”** em `/contas`
   (OAuth oficial — ver [`META_OAUTH.md`](META_OAUTH.md)); o modo **“Conexão manual
   (avançado)”** continua disponível para colar um token de longa duração manualmente.
   No **Instagram API with Unified Login**, a troca do `code` pode retornar um Business
   Integration System User Access Token (sem expiração): o Comentou não exige
   `fb_exchange_token` (só tenta quando o token tem `expires_in`; falha no exchange usa o token
   original) e descobre as contas Instagram por
   `GET /me/assigned_instagram_accounts?fields=id,username,name` (paginado), mantendo
   `/me/accounts` para Páginas/IG vinculado e `/me/instagram_accounts` como fallback legado.
   Escopos recomendados: `instagram_basic`, `instagram_manage_comments`,
   `instagram_manage_messages` (Instagram) + `pages_show_list`, `pages_read_engagement`,
   `pages_manage_engagement`, `pages_messaging` (Páginas) + `business_management`.
   `GET /me?fields=client_business_id` é opcional (guardado em metadata quando disponível).

## 7. Conexão das contas: OAuth oficial e modo manual

- **OAuth oficial (recomendado)**: `POST /social-accounts/oauth/start` gera `state` HMAC + nonce
  em cookie `HttpOnly`/`SameSite=Lax` (vínculo com o navegador; front usa
  `credentials: 'include'` e a API CORS `credentials: true`) → diálogo da Meta → callback
  público (exige state **e** cookie de nonce, sempre apaga o cookie, allowlist de motivos de
  erro) → sessão temporária `tb_oauthSessions` (tokens criptografados, TTL 15 min) → seleção no
  front → `POST .../oauth/session/:id/complete` (lock atômico por usuário `tb_userLocks`,
  planejamento completo antes de gravar, rollback + restauração da sessão em qualquer falha;
  conflito responde `409`, nunca `200` com criação parcial) cria/reconecta as contas em
  `tb_socialAccounts` no mesmo formato do modo manual. Rate limits: start 20/min; callback,
  session e complete 60/min. Detalhes, rotas e segurança em [`META_OAUTH.md`](META_OAUTH.md).
- **Conexão manual (avançado)**: `POST /social-accounts` com `accessToken` colado pelo usuário
  (criptografado com AES-256-GCM), sob o mesmo lock por usuário e a mesma regra de limite do
  OAuth. Continua funcionando mesmo sem `META_APP_ID`/`META_LOGIN_CONFIG_ID` configurados.
- Sem `META_APP_ID` + `META_APP_SECRET` + redirect válido (HTTPS em produção), o botão de OAuth
  fica indisponível (`GET /oauth/status` → `enabled: false`, `POST /oauth/start` → `503`) e o
  aviso na página orienta usar a conexão manual. Sem `META_LOGIN_CONFIG_ID`, o diálogo usa
  `META_OAUTH_SCOPES` como fallback.

## 8. Limitações conhecidas

- O fluxo OAuth cobre Facebook Login for Business / Instagram API with Unified Login (System
  User token sem `fb_exchange` obrigatório, `/me/assigned_instagram_accounts` paginado para
  várias contas IG compartilhadas, Páginas + IG vinculado via `/me/accounts` e fallback legado
  tolerante `/me/instagram_accounts`). Instagram Basic Display não é usado (não permite
  comentários/DMs). O fallback legado `/me/instagram_accounts` depende do endpoint existir para
  o tipo de app; no Unified Login a fonte principal é `assigned_instagram_accounts`.
- A listagem/resolução de posts (`/posts`, `/resolve-post`) depende das permissões de leitura da
  conta (`instagram_basic`/`pages_read_engagement` etc.); anúncios dark e posts fora de
  `/media`/`/posts` podem não ser encontrados — use ID/link ou selecione um post recente. Para
  Facebook, falha de permissão na listagem não impede o fallback por ID combinado da URL.
- Envios reais e autorização de usuários externos dependem das permissões e da revisão do app
  na Meta (App Review / modo Live); em modo Development só contas com papel no app autorizam.
- TikTok permanece apenas como marcador de plano (`tiktokBeta`) até a integração oficial.
