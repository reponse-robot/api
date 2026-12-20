# Comentou — API

> **Comentou, chegou na DM.** Automação de comentários → DM para criadores e infoprodutores no
> Instagram e Facebook, com fila FIFO em MongoDB, cotas mensais, links rastreáveis, painel
> administrativo e APIs oficiais da Meta.

Stack: **Node.js + TypeScript + Express 5 + MongoDB (Mongoose)**. Sem Redis/BullMQ.

## Como rodar

```bash
npm install
cp .env.example .env   # ajuste MONGO_URI, JWT_KEY etc.
npm run dev            # tsx watch em http://localhost:2222
```

Scripts:

| Script | O que faz |
| --- | --- |
| `npm run dev` | servidor em modo watch |
| `npm run typecheck` | `tsc --noEmit` (TypeScript estrito) |
| `npm run build` | compila para `dist/` |
| `npm start` | executa `dist/server.js` |
| `npm test` | testes dos helpers (`node --test`) |

Exemplo mínimo de `.env` local:

```env
ENVIRONMENT=DEVELOP
PORT=2222
JWT_KEY=dev-secret
MONGO_URI=mongodb://127.0.0.1:27017/comentou
FRONT_URL=http://localhost:5173
META_GRAPH_ENABLED=false
```

Sem provedor de e-mail configurado, os links de confirmação/recuperação aparecem no console e
em campos `dev*` da resposta. Com `META_GRAPH_ENABLED=false` ou token `dev-…`, os envios são
simulados e toda a fila pode ser testada localmente.

## Rotas principais (`/api/v1`)

- `/auth` — cadastro, login, verificação de e-mail, senha
- `/users` — perfil, preferências, privacidade, LGPD e administração de usuários (senha manual
  ou gerada aleatoriamente com envio de credenciais por e-mail; recuperação de senha por token
  de uso único apagado ao trocar a senha)
- `/social-accounts` — contas Instagram/Facebook conectadas (OAuth oficial da Meta em
  `/social-accounts/oauth/*` + conexão manual com token)
- `/automations` — regras de comentário → resposta/DM (spintax, cooldown, link)
- `/links` e `/r/:slug` — links curtos e rastreamento de cliques
- `/activity` — histórico de interações
- `/dashboard` — resumo e analytics
- `/queue` — estatísticas/execução da fila FIFO (admin e cron)
- `/catalog`, `/orders` — planos, loja de serviços e pedidos
- `/plan` — acesso efetivo, recursos e expiração de assinaturas
- `/export` — capabilities e exportação completa (`exportData`)
- `/notifications` — resumo semanal + cron
- `/social-accounts/webhooks/meta` — webhook oficial da Meta (comentários → fila FIFO)
- `/webhooks/payments/:provider` — webhook normalizado de pagamento

Detalhes em [`docs/API_REFERENCE.md`](docs/API_REFERENCE.md).

## Documentação

| Documento | Conteúdo |
| --- | --- |
| [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md) | camadas, pastas, ciclo de request, modelo de dados |
| [`docs/API_REFERENCE.md`](docs/API_REFERENCE.md) | todas as rotas, payloads e códigos |
| [`docs/ADMINISTRACAO.md`](docs/ADMINISTRACAO.md) | escopo administrativo completo (planos, recursos, usuários, webhooks) |
| [`docs/PLANOS_E_COTAS.md`](docs/PLANOS_E_COTAS.md) | matriz v5, `PlanAccess`, cota mensal atômica, expiração |
| [`docs/WEBHOOKS_E_FILA_FIFO.md`](docs/WEBHOOKS_E_FILA_FIFO.md) | webhook da Meta, fila FIFO (lotes de 100, `claimToken`), webhook de pagamento |
| [`docs/META_GRAPH.md`](docs/META_GRAPH.md) | Graph API oficial, criptografia de tokens, modo simulado |
| [`docs/META_OAUTH.md`](docs/META_OAUTH.md) | OAuth oficial multi-usuário da Meta: app no Meta for Developers, `config_id`, callback, sessão temporária, rotas e segurança |
| [`docs/AMBIENTE_E_CONFIGURACAO.md`](docs/AMBIENTE_E_CONFIGURACAO.md) | todas as variáveis de ambiente e checklist de produção |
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

## Fila FIFO e serverless

- Em servidor fixo, o worker contínuo (`startQueueWorker`) processa lotes de 100 em ordem FIFO
  com `claimToken`, recupera itens travados e aplica backoff.
- Na Vercel, o worker não roda: `vercel.json` agenda `/api/v1/queue/cron` a cada 5 minutos e o
  admin pode chamar `POST /api/v1/queue/run` pela aba **Fila e webhooks**.

## Testes

```bash
npm test
npm run typecheck
npm run build
```

Cobertura atual: helpers de plano (normalização de legado `plus`/`basic` → `criador`), spintax e
utilitários em `tests/helpers.test.ts`; OAuth da Meta (state/nonce/cookie, allowlist de erros,
redirect HTTPS, URL do diálogo, normalização de Páginas/Instagram, troca de tokens com `fetch`
fake, fallback, paginação, plano e snapshot de rollback, lock) em `tests/oauth.test.ts`.
O fluxo de revisão está em `../docs/REVISAO_CODIGO.md`.

## OAuth da Meta (resumo)

- Sem `META_APP_ID` + `META_APP_SECRET` + redirect URI válido (HTTPS em produção; HTTP localhost
  só em dev), a conexão automática fica indisponível (`503 META_OAUTH_NOT_CONFIGURED`; o front
  desabilita o botão) e o modo manual “Conexão manual (avançado)” continua funcionando.
- Com `META_LOGIN_CONFIG_ID` (Login for Business) o diálogo usa `config_id`; sem ele, usa
  `META_OAUTH_SCOPES` (fallback documentado em `.env.example`).
- `PUBLIC_API_URL` é a base pública HTTPS da API (mesmo padrão do `../automatize/api`; em dev,
  a URL do túnel/redirecionador; alias legado `API_PUBLIC_URL`). O `META_OAUTH_REDIRECT_URI`
  padrão é `PUBLIC_API_URL + /api/v1/social-accounts/oauth/callback` (alias legado
  `META_REDIRECT_URI`); em dev sem ambos, `http://localhost:2222/api/v1/social-accounts/oauth/callback`.
  Em `PRODUCTION`, sem `META_OAUTH_REDIRECT_URI` e sem `PUBLIC_API_URL`, o redirect fica vazio e o
  OAuth fica desabilitado (nunca cai em localhost).
- O webhook da Meta é uma URL **separada** do callback OAuth:
  `PUBLIC_API_URL + /api/v1/social-accounts/webhooks/meta` (padrão do monorepo; o alias legado
  `/api/v1/webhooks/meta` continua respondendo), com `META_WEBHOOK_VERIFY_TOKEN` (alias legado
  `META_VERIFY_TOKEN`).
- O `start` grava cookie `HttpOnly; SameSite=Lax` com o nonce do state; o callback exige state +
  cookie e sempre apaga o cookie. O front usa `credentials: 'include'` e o CORS da API
  `credentials: true`. O `complete` usa lock por usuário (`tb_userLocks`) e rollback atômico
  (resposta `{ connected, updated }`, sem `skipped`).
- Passo a passo completo em [`docs/META_OAUTH.md`](docs/META_OAUTH.md).
