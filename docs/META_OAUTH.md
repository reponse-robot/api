# OAuth oficial da Meta (Instagram Professional + Páginas do Facebook)

Fluxo de conexão **multi-usuário** em que cada usuário do Comentou autoriza o app da Meta na
própria conta, escolhe quais Páginas do Facebook e contas Instagram Professional deseja
conectar e volta para o front sem colar token manualmente. O modo manual (token colado) continua
disponível como opção secundária **“Conexão manual (avançado)”**.

- Diálogo: **Facebook Login for Business** com `config_id` (`META_LOGIN_CONFIG_ID`) e/ou escopos
  (`META_OAUTH_SCOPES` como fallback), compatível com os casos de uso **“Gerenciar mensagens e
  conteúdo no Instagram”** (Unified Login / Instagram API) e **“Gerenciar tudo na sua Página”**
  (Páginas + Messenger opcional).
- Tokens: trocados **no servidor** (`code` → token de usuário → token de longa duração), nunca
  passam pelo navegador, são criptografados com AES-256-GCM (`encryptToken`) e nunca são
  retornados pela API nem registrados em log.
- Contas criadas no mesmo formato do modo manual (`tb_socialAccounts`), então `health-check`,
  webhook `/api/v1/webhooks/meta` e o worker da fila funcionam sem alteração.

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
     contas Instagram Professional. Permissões típicas: `instagram_basic`,
     `instagram_manage_comments`, `instagram_manage_messages`.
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
   - Token: *User access token* (o Comentou troca pelo token de longa duração no servidor).
   - Copiar o **Configuration ID** → `META_LOGIN_CONFIG_ID`. Com ele definido, o diálogo usa
     `config_id` e ignora `META_OAUTH_SCOPES`.
   - Alternativa sem Configuration: deixar `META_LOGIN_CONFIG_ID` vazio e usar
     `META_OAUTH_SCOPES` (lista separada por vírgula; padrão em `.env.example`).
4. **URIs de redirecionamento OAuth**: em *Facebook Login for Business → Configurações* (e na
   configuração do caso de uso, quando aplicável) cadastrar **exatamente** a URL de callback:
   - Produção: `https://<API_PUBLICA>/api/v1/social-accounts/oauth/callback`
     (ex.: `https://api.comentou.app.br/api/v1/social-accounts/oauth/callback`);
   - Desenvolvimento: `http://localhost:2222/api/v1/social-accounts/oauth/callback`.
   O valor precisa ser **idêntico** ao `META_REDIRECT_URI` da API (sem barra final, mesmo
   protocolo/host/porta). Se `META_REDIRECT_URI` não for definido, a API usa
   `API_PUBLIC_URL + /api/v1/social-accounts/oauth/callback` ou o default local.
5. **App Secret**: copiar *Configurações → Básico → Chave secreta do app* para `META_APP_SECRET`
   (o mesmo segredo valida `x-hub-signature-256` do webhook).
6. **Webhook** (independente do OAuth, mas necessário para o produto funcionar): cadastrar
   `https://<API_PUBLICA>/api/v1/webhooks/meta` com o token `META_VERIFY_TOKEN` e assinar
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
| `META_REDIRECT_URI` | `API_PUBLIC_URL` + `/api/v1/social-accounts/oauth/callback`, ou `http://localhost:<PORT>/api/v1/social-accounts/oauth/callback` | Callback do OAuth; deve ser idêntico ao cadastrado na Meta. Em produção defina explicitamente |
| `META_OAUTH_SCOPES` | `pages_show_list,pages_read_engagement,pages_manage_engagement,pages_messaging,instagram_basic,instagram_manage_comments,instagram_manage_messages,business_management` | Escopos de fallback quando `META_LOGIN_CONFIG_ID` está vazio |
| `META_OAUTH_STATE_TTL_MS` | `600000` (10 min) | Validade do `state` assinado (CSRF) |
| `META_OAUTH_SESSION_TTL_MS` | `900000` (15 min) | Validade da sessão temporária de seleção de contas (`tb_oauthSessions`) |
| `META_GRAPH_VERSION` | `v21.0` | Versão usada no diálogo e na Graph API |
| `META_GRAPH_BASE_URL` | `https://graph.facebook.com` | Base da Graph API (o diálogo usa `https://www.facebook.com/<versão>/dialog/oauth`) |
| `TOKEN_ENCRYPTION_KEY` | derivada em dev | Chave AES-256-GCM dos tokens (sessão OAuth e `tb_socialAccounts`); obrigatória em produção |

`GET /api/v1/social-accounts/oauth/status` (autenticado) devolve
`{ enabled, hasConfigId, missing }` sem valores de segredo — o front usa `enabled` para
habilitar/desabilitar o botão principal.

## 3. Fluxo ponta a ponta

```
Front (/contas)                  API Comentou                          Meta
   │ POST /oauth/start ──────────▶ gera state HMAC { userId, nonce, exp }
   │◀──────────── { url } ──────── monta dialog/oauth (config_id ou scope)
   │ window.location.href = url ───────────────────────────────────────▶ login/autorização
   │                                                                      │
   │◀─ 302 /contas?oauth=error&reason=... (cancelou/erro) ◀── callback ◀─┘
   │
   │ GET /oauth/callback?code&state (público)
   │                               │ valida state (HMAC + expiração)
   │                               │ troca code → token curto (§ no servidor)
   │                               │ fb_exchange_token → token longo (~60 dias)
   │                               │ GET /me/accounts (Páginas + IG vinculado)
   │                               │ GET /me/instagram_accounts (fallback tolerante)
   │                               │ grava tb_oauthSessions (TTL 15 min, tokens cifrados)
   │◀─ 302 /contas?oauth=<sessionId> (ou ?oauth=empty)
   │
   │ GET /oauth/session/:id ──────▶ candidatos SEM tokens + limite/vagas
   │ POST /oauth/session/:id/complete { keys } ─▶ valida dono/limite/conflito
   │                               │ cria/reconecta tb_socialAccounts (token cifrado)
   │◀─ { connected, updated, skipped } (contas públicas, sem tokens)
   │ invalida ['social-accounts'], ['dashboard'], ['plan'] e limpa a query
```

- O `state` é assinado com `signOAuthState(userId)` (`helpers/oauthState.ts`): payload
  `{ userId, nonce, exp }` em base64url + HMAC-SHA256 com `JWT_KEY` (fallback de dev quando
  vazio; em produção `JWT_KEY` é obrigatório), comparação em tempo constante e expiração.
- O callback é **público** porque a Meta redireciona o navegador sem header `Authorization`.
  A confiança vem do `state` assinado (identifica o usuário) e da troca do `code` no servidor.
- Se o usuário negar (`error=access_denied`), o state for inválido/expirado, faltar `code`, o
  OAuth não estiver configurado ou a Meta falhar, a API responde `302` para
  `${APP_URL}/contas?oauth=error&reason=<motivo amigável>` — nunca detalhes técnicos.
  Motivos: `access_denied`, `invalid_state`, `missing_code`, `config`, `meta_error`,
  `server_error`.
- Se a autorização não retornar nenhuma conta utilizável → `302` para
  `${APP_URL}/contas?oauth=empty`.
- Sucesso → `302` para `${APP_URL}/contas?oauth=<sessionId>`; o front abre o modal de seleção.

## 4. Descoberta e normalização de contas (`providers/metaOAuth.ts`)

1. `GET /<versão>/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name}&limit=100`
   (segue `paging.next` somente se for do mesmo host/base configurado, até 5 páginas).
2. Fallback tolerante para Unified Login/Instagram:
   `GET /<versão>/me/instagram_accounts?fields=id,username,name,access_token&limit=100`.
   Qualquer erro (rede, 400, 404, endpoint inexistente) é ignorado e retorna lista vazia.
   Quando o item traz `access_token`, ele é usado; contas já vinculadas a uma Página têm
   prioridade e mantêm o token da Página.
3. `normalizeMetaCandidates` gera candidatos únicos com chave `key = "<PLATFORM>:<externalId>"`:

| Plataforma | `externalId` | `username` / `name` | Token | `metadata` |
| --- | --- | --- | --- | --- |
| `FACEBOOK` | `page.id` | `page.name` | `page.access_token` | `{ source: 'oauth', oauth: true, pageId, pageName }` |
| `INSTAGRAM` (vinculado à Página) | `instagram_business_account.id` | `ig.username \|\| ig.name \|\| page.name` / `ig.name \|\| username \|\| page.name` | token da Página (ou do IG se presente) | `{ source: 'oauth', oauth: true, pageId: page.id, pageName: page.name, instagramBusinessId: ig.id }` |
| `INSTAGRAM` (fallback `/me/instagram_accounts`) | `ig.id` | `ig.username \|\| ig.name \|\| ig.id` / idem | `access_token` do item (obrigatório) | `{ source: 'oauth', oauth: true, pageId: null, pageName: null, instagramBusinessId: ig.id }` |

- Páginas sem `access_token` não viram candidato `FACEBOOK` (o respectivo IG ainda pode ser
  candidato se tiver token próprio).
- `username` é normalizado sem `@`; `tokenExpiresAt` recebe a expiração do token de longa
  duração (~60 dias) quando a Meta informa `expires_in`.
- Erros da Graph API viram `MetaOAuthError { message amigável, step, httpStatus, metaCode }` —
  a mensagem **nunca** contém URL, `client_secret`, `code` ou token.
- O endpoint `/me/instagram_accounts` pode não existir para todos os tipos de app/versão; por
  isso é tolerante. O caminho garantido para Instagram Professional é o vinculado a uma Página
  em `/me/accounts` (caso de uso “Gerenciar mensagens e conteúdo no Instagram” com Unified Login
  expõe esse vínculo quando as permissões são concedidas).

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
  dono e `expiresAt > agora`; `DELETE` também remove. Se a validação do `complete` falhar antes
  de criar qualquer conta (chave inválida, conflito, limite), a sessão é restaurada para o
  usuário ajustar a seleção sem refazer o login na Meta.

## 6. Rotas

Todas em `/api/v1/social-accounts/oauth` (detalhes no [`API_REFERENCE.md`](API_REFERENCE.md)):

| Método | Rota | Acesso | Descrição |
| --- | --- | --- | --- |
| GET | `/oauth/status` | autenticado + recurso `socialAccounts` | `{ enabled, hasConfigId, missing }` |
| POST | `/oauth/start` | autenticado + recurso `socialAccounts` (rate limit 20/min por IP) | `{ url }` do diálogo; `503 META_OAUTH_NOT_CONFIGURED` se faltar configuração |
| GET | `/oauth/callback` | **público** | valida state, troca code/token, descobre contas e redireciona para o front |
| GET | `/oauth/session/:sessionId` | autenticado (dono) | `{ id, provider, expiresAt, candidates, limit, currentCount, availableSlots }`; candidatos sem tokens |
| POST | `/oauth/session/:sessionId/complete` | autenticado (dono) | body `{ keys: string[] }` (chaves `PLATFORM:externalId`); retorna `{ connected, updated, skipped }` |
| DELETE | `/oauth/session/:sessionId` | autenticado (dono) | cancela a sessão `{ id, canceled: true }` |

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
   desconhecida → `400 OAUTH_INVALID_SELECTION`.
2. Sessão inexistente/de outro usuário → `404 OAUTH_SESSION_NOT_FOUND`; expirada →
   `410 OAUTH_SESSION_EXPIRED` (sessão expirada é apagada).
3. Conflito com conta de outro usuário → `409 ACCOUNT_ALREADY_CONNECTED`, sem criar nada.
4. Limite do plano (`access.maxSocialAccounts`; admin sem limite): conta apenas as selecionadas
   que ainda **não** existem para o usuário. Se exceder → `403 ACCOUNT_LIMIT_REACHED` com
   `{ limit, current, available }` e mensagem indicando quantas ainda pode conectar; nada é
   criado e a sessão é restaurada para ajustar a seleção.
5. Para cada selecionada:
   - já existe conta do usuário com `(platform, externalId)` → reconexão: atualiza
     `accessTokenEnc`, `username`, `tokenExpiresAt`, `metadata`, `healthStatus: 'connected'`,
     `lastError: null`, `lastCheckedAt` (preserva `id`, `isActive`, automações e histórico);
   - não existe → cria `tb_socialAccounts` com `userId`, `platform`, `externalId`, `username`,
     `accessTokenEnc`, `tokenExpiresAt`, `metadata`, `isActive: true`,
     `healthStatus: 'connected'`.
   Corrida no índice único `(platform, externalId)` é tratada: mesma conta do usuário é
   atualizada; de outro usuário entra em `skipped` (`{ key, reason: 'conflict' }`).
6. Resposta: `{ connected: [contas públicas], updated: [contas públicas], skipped: [...] }` —
   sempre via `toPublicAccount`, sem tokens.

## 7. Segurança

- **CSRF/state**: HMAC-SHA256 sobre payload base64url com `userId`, `nonce` aleatório (16
  bytes) e `exp`; comparação em tempo constante (`crypto.timingSafeEqual`); validade
  `META_OAUTH_STATE_TTL_MS`. State inválido/adulterado/expirado → redirect `invalid_state`.
- **Sem confiança em dados do query**: do callback só são lidos `code`, `state` e `error`;
  `error_description` nunca é repassado ao front nem logado.
- **Tokens em repouso**: AES-256-GCM (`TOKEN_ENCRYPTION_KEY`) tanto em `tb_oauthSessions` quanto
  em `tb_socialAccounts`; `accessToken`/`accessTokenEnc` nunca aparecem em respostas (listagem,
  sessão, complete, exportação, LGPD) e nunca são logados.
- **Logs**: falhas de OAuth registram apenas `step`, `httpStatus` e `metaCode` (ou nome/código do
  erro), nunca URL, `code`, `client_secret` ou token.
- **Ownership**: `session`, `complete` e `cancel` filtram por `{ id, userId }` — um usuário não
  lê nem completa sessão de outro (resposta 404).
- **Uso único**: claim atômico `findOneAndDelete` no `complete`; `delete` no `cancel` e na
  expiração; TTL no MongoDB.
- **Rate limit**: `POST /oauth/start` limitado a 20 requisições/min por IP (em memória, por
  processo).
- **Paginação**: `paging.next` de `/me/accounts` só é seguido se tiver a mesma origem da
  `META_GRAPH_BASE_URL` (evita vazar `access_token` para outro host).
- **Erros amigáveis**: mensagens de `MetaOAuthError` são fixas e genéricas; o front recebe
  apenas `?oauth=error&reason=<motivo>`.

## 8. Compatibilidade com o restante do sistema

- `tb_socialAccounts` continua com `platform`, `externalId` (IG Business ID para Instagram;
  Page ID para Facebook), `username`, `accessTokenEnc`, `metadata` contendo
  `instagramBusinessId`/`pageId`/`source: 'oauth'`/`oauth: true`.
- `POST /social-accounts/:id/health-check`, o webhook `/api/v1/webhooks/meta` (roteamento por
  `(platform, externalId)`) e o worker da fila funcionam sem mudança; o loop guard usa
  `metadata.instagramBusinessId`, preenchido pelo OAuth.
- A criação manual (`POST /social-accounts`) compartilha a mesma regra de limite
  (`checkAccountQuota` em `socialAccountService.ts`) e mantém o comportamento anterior
  (duplicidade → 409, limite → 403 `ACCOUNT_LIMIT_REACHED`).

## 9. Arquivos relacionados

| Arquivo | Papel |
| --- | --- |
| `src/config/env.ts` / `.env.example` | variáveis `META_APP_ID`, `META_LOGIN_CONFIG_ID`, `META_REDIRECT_URI`, `META_OAUTH_SCOPES`, `META_OAUTH_STATE_TTL_MS`, `META_OAUTH_SESSION_TTL_MS` |
| `src/helpers/oauthState.ts` | `signOAuthState` / `verifyOAuthState` (HMAC-SHA256, expiração, timing-safe) |
| `src/providers/metaOAuth.ts` | URL do diálogo, troca de code, token longo, `/me/accounts`, `/me/instagram_accounts`, normalização |
| `src/domains/schemas/tb_oauthSessions.ts` | sessão temporária com tokens criptografados e índice TTL |
| `src/modules/socialAccounts/socialAccountOAuthController.ts` | status, start, callback, session, complete, cancel |
| `src/modules/socialAccounts/socialAccountService.ts` | projeção pública, limite de contas (`checkAccountQuota`), upsert OAuth |
| `src/modules/socialAccounts/socialAccountRouter.ts` | callback público + rotas autenticadas |
| `tests/oauth.test.ts` | testes de state, URL, normalização, trocas de token (fetch fake), fallback e paginação |
| `FRONT/src/pages/Accounts.tsx` | botão principal, modal de seleção, toasts e retorno `?oauth=` |
| `FRONT/src/lib/api.ts` / `FRONT/src/types.ts` | `oauthStatus`, `oauthStart`, `oauthSession`, `oauthComplete`, `oauthCancel` e tipos |

## 10. Testes e limitações

- Coberto por testes unitários (`npm test` em `API/`): `oauthState` (válido, adulterado,
  expirado, segredo errado, formato inválido), `buildOAuthUrl` (`config_id` vs `scope`),
  `getMetaOAuthStatus`, `normalizeMetaCandidates`, `exchangeCodeForToken`,
  `exchangeForLongLivedToken`, `discoverMetaAssets` (fallback IG tolerante a 404) e paginação
  confiável — todos com `fetch` injetado.
- **Não testado contra a Meta real** nesta entrega: a autorização no diálogo, as permissões do
  app, o `/me/instagram_accounts` real e a revogação/expiração de tokens dependem do app Meta
  configurado e aprovado. Valide em modo Development com uma Página de teste e um Instagram
  Professional vinculado antes de publicar.
- O fluxo não cobre Instagram Basic Display (não permite comentários/DMs) nem login nativo do
  Instagram fora do Facebook Login for Business. Para Instagram sem Página vinculada, o
  candidato depende do fallback `/me/instagram_accounts` retornar a conta com token.

## 11. Solução de problemas

| Sintoma | Causa provável / ação |
| --- | --- |
| Botão “Conectar com Instagram/Facebook” desabilitado e aviso de indisponibilidade | `GET /oauth/status` retornou `enabled: false` — faltam `META_APP_ID`, `META_APP_SECRET` ou `META_REDIRECT_URI`; ver `missing` na resposta. Use a conexão manual ou configure o `.env` e reinicie a API |
| `POST /oauth/start` → `503 META_OAUTH_NOT_CONFIGURED` | mesma causa acima (API sem env de OAuth) |
| Retorno `?oauth=error&reason=invalid_state` | `state` expirado (`META_OAUTH_STATE_TTL_MS`), adulterado ou `JWT_KEY` mudou entre start e callback (ex.: instâncias com segredos diferentes) |
| Retorno `?oauth=empty` | Nenhuma Página/IG utilizável: o usuário não é admin da Página, o app não recebeu `pages_show_list`, o IG não está vinculado à Página ou as permissões do `config_id`/escopos não foram marcadas |
| Retorno `?oauth=error&reason=meta_error` | Redirect URI diferente do cadastrado, App Secret incorreto, `code` já usado/expirado ou permissão negada. Conferir logs da API (`[oauth] callback falhou em <step>`) e o painel da Meta |
| `403 ACCOUNT_LIMIT_REACHED` no complete | Seleção tem mais contas novas do que as vagas do plano (`available`). A sessão é restaurada: desmarque contas ou faça upgrade |
| `409 ACCOUNT_ALREADY_CONNECTED` | Conta já conectada em outro usuário do Comentou. Desmarque a conta marcada como indisponível |
| `410 OAUTH_SESSION_EXPIRED` / `404 OAUTH_SESSION_NOT_FOUND` | Sessão passou de `META_OAUTH_SESSION_TTL_MS`, já foi concluída/cancelada ou é de outro usuário. Inicie novamente |
| Conta conecta mas health-check/webhook não funcionam | Confirme que o webhook está assinado nos campos certos e que o app tem as permissões aprovadas; tokens de Página só funcionam para a Página/IG vinculado autorizado |
