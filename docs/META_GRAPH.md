# Integração oficial com a Meta (Instagram/Facebook)

O Comentou usa **somente APIs oficiais da Meta**:

- **Webhooks** (`/webhooks/meta`) para receber comentários e menções de contas Instagram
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

## 6. Permissões e configuração no app da Meta (produção)

1. Criar um app em developers.facebook.com com os produtos Instagram Graph API e Webhooks.
2. Configurar o webhook `https://<API>/api/v1/webhooks/meta` com o mesmo `META_VERIFY_TOKEN`.
3. Assinar os campos `comments`, `feed` e `mentions`.
4. Copiar o App Secret para `META_APP_SECRET` (validação `x-hub-signature-256`).
5. Gerar tokens de longa duração para as contas e cadastrá-los no Comentou (Configurações →
   Contas conectadas). Tokens são armazenados criptografados.

## 7. Limitações conhecidas

- A API não faz o fluxo OAuth completo dentro do Comentou: o token é colado/importado pelo
  usuário no formulário de conta (com aviso de criptografia). Um fluxo OAuth guiado pode ser
  adicionado sem mudar o contrato de armazenamento (`accessTokenEnc`).
- Envios reais dependem das permissões e da revisão do app na Meta.
- TikTok permanece apenas como marcador de plano (`tiktokBeta`) até a integração oficial.
