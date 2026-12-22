# Segurança e privacidade — DMGo API

## 1. Autenticação e sessão

- JWT assinado com `JWT_KEY` (HS256, validade `JWT_EXPIRES_IN`, padrão 7 dias). O payload
  carrega apenas `sub` (id do usuário) e `type`; as permissões são sempre relidas do banco por
  `authMiddleware`.
- `authMiddleware` recusa a cada requisição:
  - token ausente/inválido/expirado → `401`;
  - usuário inexistente → `401`;
  - `status = blocked` → `403` (`ACCOUNT_BLOCKED`);
  - `emailVerified = false` → `403` (`EMAIL_NOT_VERIFIED`);
  - `status = inactive` → `403` (`ACCOUNT_INACTIVE`).
- `requireAdmin` valida `req.auth.type === 'admin'` (valor do banco).
- Cadastro público usa `ADMIN_EMAILS` para promover o dono; os demais nascem `type=user` no
  sentinela `free` (sem plano/sem acesso). `ADMIN_STRICT=true` rebaixa admins fora da lista.
- `optionalAuth` (rotas públicas que mudam de comportamento com sessão, como
  `/catalog/plans?all=1`) também relê o usuário do banco: token de admin rebaixado/bloqueado não
  mantém privilégios.
- **Rate limit** em memória (`middleware/rateLimit.middleware.ts`): login 20/15 min por IP e
  por e-mail; cadastro 20/h por IP; verificação 30/15 min; reenvio de verificação e recuperação
  de senha 5/15 min por IP e e-mail; redefinição 15/15 min. Resposta `429` com
  `code: RATE_LIMITED` e `Retry-After`. O IP vem de `req.ip` com `trust proxy` configurado por
  `TRUST_PROXY` (padrão 1 salto); não lemos `x-forwarded-for` diretamente, pois o cliente pode
  forjá-lo.

## 2. Senhas e códigos

- Senhas com hash **bcrypt** (custo 10), mínimo 8 caracteres. Nunca retornadas em respostas.
- Confirmação de e-mail: código aleatório de 32 bytes; banco guarda apenas SHA-256 + validade
  de 30 minutos. Código usado/vencido é apagado e não pode ser reutilizado. Reenvio responde de
  forma genérica para não revelar se o e-mail existe.
- Recuperação de senha: token aleatório de 32 bytes com hash SHA-256 e validade de 1 hora. O
  consumo é atômico (`findOneAndUpdate` condicionado a hash válido e não expirado) e já apaga
  `resetTokenHash`/`resetTokenExpires`; o link é de uso único e não pode ser reutilizado nem em
  requisições concorrentes. Qualquer troca de senha (recuperação, autoatendimento ou admin)
  também apaga o token pendente. O link (`resetUrl`) só é devolvido em desenvolvimento quando o
  e-mail não foi entregue; em produção nunca aparece na resposta (falha de SMTP não expõe token).
  O fluxo fica disponível na tela de login pelo link “Esqueci a senha”.
- Troca da própria senha (`PUT /users/me/password`) exige `currentPassword` válida (bcrypt);
  a senha do admin em `PATCH /users/:userId/password` é ação de suporte autenticada como admin.
- Conta criada por compra (webhook) ou pelo painel admin nasce pendente (`status=inactive`,
  `emailVerified=false`) e recebe e-mail de validação com link/código (validade 30 min). Ao
  validar o e-mail (`POST /auth/verify-email`), a conta é ativada e uma nova senha **gerada
  aleatoriamente** (`generatePassword(14)`: maiúscula, minúscula, dígito e símbolo via
  `crypto.randomInt`), com hash bcrypt, é enviada por e-mail (`sendAccessCredentialsEmail`).
  O admin pode redefinir senha manualmente/gerar e enviar por e-mail na edição; quando o envio
  falha, a resposta administrativa devolve `generatedPassword` para o admin repassar por canal
  seguro (nunca é gravada em log).

## 3. Segredos e comparações

- `safeEqual` compara segredos em tempo constante (`crypto.timingSafeEqual`) para webhooks,
  crons e `hub.verify_token`.
- Assinatura da Meta (`x-hub-signature-256`) validada com HMAC-SHA256 sobre o corpo bruto
  (`req.rawBody`), antes de qualquer parsing de negócio.
- Sem `META_APP_SECRET`, o webhook da Meta responde `503` em produção (em desenvolvimento fica
  aberto). Sem `CAKTO_WEBHOOK_SECRET`, o webhook Cakto responde `503` em qualquer ambiente
  (fail-closed).
- **Webhook Cakto:** HMAC-SHA256 `X-Cakto-Signature: v1=<hex>` sobre
  `${X-Cakto-Timestamp}.${corpoCru}` (corpo lido com `express.raw` antes do `express.json`),
  tolerância anti-replay configurável (`CAKTO_WEBHOOK_TOLERANCE_SECONDS`, default 300, faixa
  30–900), comparação em tempo constante contra um ou vários segredos (`CAKTO_WEBHOOK_SECRET`,
  separados por vírgula) e fallback opcional pelo `secret` do corpo somente quando não há headers
  de assinatura (`CAKTO_ALLOW_BODY_SECRET`, default `true` em dev e `false` em `PRODUCTION`); com
  headers presentes o HMAC precisa ser válido. O segredo nunca é logado nem persistido; apenas um
  hash de diagnóstico fica disponível. A rota tem limiter dedicado (1000 req/min) e montagem antes
  do `express.json()`. O processamento usa `claimToken` por claim (worker antigo não sobrescreve
  resultado) e lock por comprador (`tb_userLocks`) para serializar ativação/ciclo de vida.
- **LGPD no webhook Cakto:** o payload persistido é uma allowlist (sem `secret`, documento,
  telefone, endereço, nascimento ou blocos de cartão/meio de pagamento). Retenção padrão de 30
  dias (`CAKTO_EVENTS_RETENTION_DAYS`, `0` desliga), além de exclusão manual pelo admin.
- O webhook Cakto é **fail-closed no mapeamento**: sem mapeamento local ativo
  (`tb_caktoMappings`, apenas `criador`/`pro`/`agencia`) nada é concedido (`FAILED /
  unmapped-product`). Não há confirmação do pedido via API da Cakto nesta entrega (ver limitações
  em `INTEGRACAO_CAKTO.md`).
- `CRON_SECRET` (`Authorization: Bearer`) ou `PAYMENT_WEBHOOK_SECRET` (header
  `x-webhook-secret`/campo `secret` no corpo — segredo alternativo apenas de rotinas agendadas)
  protegem `/queue/cron`, `/notifications/weekly-cron` e `/plan/expire-cron`. Segredos em query
  string não são aceitos.

## 4. Tokens de contas sociais

- Criptografados com **AES-256-GCM** (`v1:iv:tag:ciphertext`). A chave vem de
  `TOKEN_ENCRYPTION_KEY` (obrigatória em produção; derivada de `JWT_KEY` em dev).
- Nunca retornados por listagem, exportação (`buildUserDataBundle` remove `accessTokenEnc` e
  `refreshTokenEnc`) ou logs.
- Erros de token da Meta (190/102) marcam a conta como `needs_reconnect`, sem expor o token.
- **OAuth da Meta**: `state` assinado com HMAC-SHA256 (`{ userId, nonce, exp }`, comparação em
  tempo constante e TTL `META_OAUTH_STATE_TTL_MS`) impede CSRF, e o `nonce` aleatório de uso
  único é gravado em cookie `dmgo_oauth_nonce` (`HttpOnly`, `SameSite=Lax`,
  `Path=/api/v1/social-accounts/oauth`, `Max-Age` = TTL do state, `Secure` em produção) para
  vincular o fluxo ao navegador que o iniciou. O callback público exige o cookie e compara o
  nonce em tempo constante (sem cookie/divergente → `invalid_state` sem trocar o `code`), apaga
  o cookie em toda saída (sucesso ou erro) e só lê `code`/`state`/`error`, redirecionando com
  motivo de uma allowlist (`access_denied`, `invalid_state`, `missing_code`, `config`,
  `meta_error`, `server_error`). O front envia `credentials: 'include'` e o CORS usa
  `credentials: true` com o callback de origem já existente. Tokens OAuth são trocados no
  servidor, nunca trafegam pelo navegador nem são logados; a sessão temporária
  `tb_oauthSessions` guarda tokens criptografados (AES-256-GCM), tem TTL curto com índice TTL e
  é de uso único (claim atômico no `complete`), restrita ao dono. `complete` e a criação manual
  usam lock atômico por usuário (`tb_userLocks`, TTL 15s, token de posse) ao redor de limite +
  gravação; o `complete` valida/planeja tudo antes de gravar (inclusive decrypt dos tokens),
  tira snapshots e faz rollback + restauração da sessão em qualquer falha (conflito/duplicidade
  → `409`, erro inesperado → `500`), sem criação parcial. Rate limits: start 20/min; callback,
  session e complete 60/min (IP e usuário). Detalhes em [`META_OAUTH.md`](META_OAUTH.md).

## 5. Privacidade e LGPD

- **Minimização**: cliques guardam apenas `hashIp` (SHA-256 com sal `CLICK_IP_SALT`), user-agent
  e referer; o IP puro nunca é persistido.
- **Titular**:
  - `GET /users/me/privacy` — resumo com contagens e o que é/não é armazenado;
  - `GET /users/me/data` — cópia JSON completa (conta, contas sociais sem tokens, automações,
    links, cliques, interações, cotas e pedidos), sem depender do plano;
  - `DELETE /users/me` — exclusão em cascata de contas sociais, automações, links, cliques,
    interações, cotas, assinaturas e pedidos, seguida da exclusão do usuário.
- **Contas sociais**: excluir remove as automações vinculadas; excluir link remove cliques e
  limpa referências em automações.
- **Front**: tokens nunca são guardados em `localStorage` (apenas o JWT de sessão `dmgo.auth`
  e o tema `dmgo.theme`); exportações são geradas no navegador; o service worker não faz
  cache de respostas da API.

## 6. Validação de entrada

- Helpers `str`, `optStr`, `num`, `bool`, `isEmail` normalizam e limitam entradas.
- Limites: `targetUrl` http/https; `slug` `/^[a-z0-9-]{3,40}$/`; templates e keywords com
  listas normalizadas; `cooldownMinutes` inteiro não negativo; paginação de atividade limitada a
  100; analytics entre 7 e 90 dias.
- Mongoose aplica `min`/`max`/`enum` nos schemas e índices únicos parciais para evitar
  duplicidade.

## 7. Cabeçalhos e erros

- `x-powered-by` desabilitado.
- CORS restrito em produção a domínios oficiais, previews do front na Vercel e `CORS_ORIGINS`.
- `errorHandler` evita vazar stack trace: respostas genéricas em 500, 400 para JSON inválido e
  409 para duplicidade Mongo.
- `express.json({ limit: '2mb' })` limita o tamanho do corpo.

## 8. Boas práticas de operação

- Rotacionar `JWT_KEY`, `TOKEN_ENCRYPTION_KEY`, `CAKTO_WEBHOOK_SECRET`, `PAYMENT_WEBHOOK_SECRET`
  (crons), `META_APP_SECRET` e `CRON_SECRET` em caso de suspeita. Trocar `TOKEN_ENCRYPTION_KEY`
  exige recriptografar os tokens existentes (ou recadastrar as contas sociais). Em dev, os tokens
  são derivados de `JWT_KEY` quando `TOKEN_ENCRYPTION_KEY` não está definida: trocar `JWT_KEY`
  invalida `state` OAuth e tokens derivados.
- Monitorar `tb_webhookQueue` (`failed`), eventos `tb_caktoEvents` com status `FAILED`/`RECEIVED`
  pendentes (aba **Fila e webhooks** → Reprocessar/Processar pendentes) e logs de e-mail não
  entregue.
- Habilitar backups no MongoDB Atlas e alertas de acesso.
