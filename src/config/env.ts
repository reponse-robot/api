import dotenv from 'dotenv'

dotenv.config()

function bool(value: string | undefined, fallback = false): boolean {
  if (value === undefined || value === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())
}

function int(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

function intInRange(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

function nonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.floor(parsed)
}

// API em 2222 e Vite em 5173 (padrões). Em dev, o gateway same-site opcional
// (scripts/dev-gateway.mjs) escuta em GATEWAY_PORT (exemplo 3000) e pode ser
// o alvo do cloudflared, sem alterar a porta real da API.
const IS_PRODUCTION_ENV = (process.env['ENVIRONMENT'] || 'DEVELOP').toUpperCase() === 'PRODUCTION'
const DEFAULT_PORT = 2222
const SMTP_PORT = int(process.env['SMTP_PORT'], 587)
const PORT = int(process.env['PORT'], DEFAULT_PORT)
// Base pública HTTPS da API (em dev, a URL do túnel cloudflared/redirecionador
// apontando para o gateway local). Sempre sem barra final.
const PUBLIC_API_URL = (process.env['PUBLIC_API_URL'] || '').replace(/\/+$/, '')
const META_WEBHOOK_PATH = '/api/v1/social-accounts/webhooks/meta'
const META_OAUTH_CALLBACK_PATH = '/api/v1/social-accounts/oauth/callback'
export const CAKTO_WEBHOOK_PATH = '/api/v1/payments/webhooks/cakto'

// Escopos padrão do OAuth da Meta quando não há `META_LOGIN_CONFIG_ID`
// (Login for Business / Unified Login com config_id tem prioridade).
const META_OAUTH_SCOPES_DEFAULT =
  'pages_show_list,pages_read_engagement,pages_manage_engagement,pages_messaging,instagram_basic,instagram_manage_comments,instagram_manage_messages,business_management'

// Redirect URI do OAuth: prefira definir META_OAUTH_REDIRECT_URI explicitamente
// (o valor precisa ser idêntico ao cadastrado no app da Meta). Sem ela, deriva
// de PUBLIC_API_URL; em desenvolvimento, sem PUBLIC_API_URL, aponta para a API
// local. Em PRODUCTION nunca cai em localhost: sem URL explícita/PUBLIC_API_URL
// fica vazio e o OAuth fica indisponível até ser configurado corretamente.
function defaultMetaRedirectUri(): string {
  const explicit = (process.env['META_OAUTH_REDIRECT_URI'] || '').trim()
  if (explicit) return explicit
  if (PUBLIC_API_URL) return `${PUBLIC_API_URL}${META_OAUTH_CALLBACK_PATH}`
  if ((process.env['ENVIRONMENT'] || 'DEVELOP') === 'PRODUCTION') return ''
  return `http://localhost:${PORT}${META_OAUTH_CALLBACK_PATH}`
}

// Saltos de proxy confiados pelo Express (`trust proxy`). Em Vercel/atrás de um
// proxy reverso, 1 salto; use 0 para desligar, ou N para N proxies.
function trustProxySetting(raw: string | undefined): number | boolean {
  if (raw === undefined || raw === '') return 1
  if (/^\d+$/.test(raw.trim())) return Number(raw.trim())
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

export const env = {
  PORT,
  ENVIRONMENT: process.env['ENVIRONMENT'] || 'DEVELOP',
  TRUST_PROXY: trustProxySetting(process.env['TRUST_PROXY']),
  JWT_KEY: process.env['JWT_KEY'] || '',
  JWT_EXPIRES_IN: process.env['JWT_EXPIRES_IN'] || '7d',

  MONGO_URI: process.env['MONGO_URI'] || '',
  MONGO_USER: process.env['MONGO_USER'] || '',
  MONGO_PASSWORD: process.env['MONGO_PASSWORD'] || '',
  MONGO_URL: process.env['MONGO_URL'] || '',
  MONGO_ENVIRONMENT: process.env['MONGO_ENVIRONMENT'] || 'dmgo',

  APP_URL: process.env['FRONT_URL'] || process.env['APP_URL'] || 'http://localhost:5173',
  CORS_ORIGINS: process.env['CORS_ORIGINS'] || process.env['FRONT_URL'] || '',

  // Base pública HTTPS da API (sem barra final). Usada para derivar o redirect
  // do OAuth, a URL do webhook (diagnóstico) e o domínio de links curtos.
  PUBLIC_API_URL,
  META_WEBHOOK_PATH,
  META_OAUTH_CALLBACK_PATH,

  // Domínio curto usado nos links de rastreamento (/r/:slug). Por padrão
  // aponta para a própria API; em produção use um subdomínio apontando para a API.
  SHORT_DOMAIN: (
    process.env['SHORT_DOMAIN'] ||
    PUBLIC_API_URL ||
    `http://localhost:${PORT}`
  ).replace(/\/$/, ''),
  // Sal usado para gerar o hash do IP nos cliques (nunca guardamos o IP puro).
  CLICK_IP_SALT: process.env['CLICK_IP_SALT'] || process.env['JWT_KEY'] || 'dmgo-dev-salt',

  // Chave AES-256-GCM para criptografar tokens das contas sociais (64 hex ou base64 de 32 bytes).
  TOKEN_ENCRYPTION_KEY: process.env['TOKEN_ENCRYPTION_KEY'] || '',

  // Meta (Instagram/Facebook) — webhook oficial e Graph API.
  META_APP_ID: process.env['META_APP_ID'] || '',
  META_APP_SECRET: process.env['META_APP_SECRET'] || '',
  META_WEBHOOK_VERIFY_TOKEN: process.env['META_WEBHOOK_VERIFY_TOKEN'] || '',
  META_GRAPH_VERSION: process.env['META_GRAPH_VERSION'] || 'v21.0',
  META_GRAPH_BASE_URL: (process.env['META_GRAPH_BASE_URL'] || 'https://graph.facebook.com').replace(/\/$/, ''),
  META_GRAPH_ENABLED: bool(process.env['META_GRAPH_ENABLED'], true),

  // OAuth oficial da Meta (Facebook Login for Business / Unified Login).
  // `META_LOGIN_CONFIG_ID` é o config_id do Login for Business; sem ele, o
  // diálogo usa `META_OAUTH_SCOPES` como fallback.
  META_LOGIN_CONFIG_ID: process.env['META_LOGIN_CONFIG_ID'] || '',
  META_OAUTH_REDIRECT_URI: defaultMetaRedirectUri(),
  META_OAUTH_SCOPES: (process.env['META_OAUTH_SCOPES'] || META_OAUTH_SCOPES_DEFAULT).trim(),
  META_OAUTH_STATE_TTL_MS: int(process.env['META_OAUTH_STATE_TTL_MS'], 10 * 60 * 1000),
  // TTL da sessão temporária de seleção de contas (tokens criptografados).
  META_OAUTH_SESSION_TTL_MS: int(process.env['META_OAUTH_SESSION_TTL_MS'], 15 * 60 * 1000),

  // Disparos em lote (broadcast) para contatos que já interagiram com a conta.
  // Modelo de teste: lotes de 100 contatos a cada 15 minutos, com fila MongoDB
  // própria (mesmo padrão FIFO/claimToken da fila de webhooks).
  BROADCAST_BATCH_SIZE: intInRange(process.env['BROADCAST_BATCH_SIZE'], 100, 1, 100),
  BROADCAST_INTERVAL_MINUTES: intInRange(process.env['BROADCAST_INTERVAL_MINUTES'], 15, 1, 1440),
  BROADCAST_SEND_DELAY_MS: intInRange(process.env['BROADCAST_SEND_DELAY_MS'], 500, 0, 5000),
  BROADCAST_MAX_RECIPIENTS: intInRange(process.env['BROADCAST_MAX_RECIPIENTS'], 10000, 1, 100000),
  BROADCAST_WORKER_IDLE_MS: intInRange(process.env['BROADCAST_WORKER_IDLE_MS'], 15000, 1000, 600000),
  BROADCAST_MAX_ATTEMPTS: intInRange(process.env['BROADCAST_MAX_ATTEMPTS'], 3, 1, 10),
  BROADCAST_LOCK_TIMEOUT_MS: int(process.env['BROADCAST_LOCK_TIMEOUT_MS'], 10 * 60 * 1000),

  // Fila FIFO (MongoDB) em lotes de 100.
  QUEUE_BATCH_SIZE: int(process.env['QUEUE_BATCH_SIZE'], 100),
  QUEUE_IDLE_MS: int(process.env['QUEUE_IDLE_MS'], 2000),
  QUEUE_CYCLE_MS: int(process.env['QUEUE_CYCLE_MS'], 200),
  QUEUE_MAX_ATTEMPTS: int(process.env['QUEUE_MAX_ATTEMPTS'], 3),
  QUEUE_LOCK_TIMEOUT_MS: int(process.env['QUEUE_LOCK_TIMEOUT_MS'], 5 * 60 * 1000),
  QUEUE_WORKER_ENABLED: bool(process.env['QUEUE_WORKER_ENABLED'], true),

  // Fallback de polling de comentários (quando o webhook da Meta não entrega).
  // Em processo fixo (VPS) roda no loop interno; em serverless o cron
  // `/queue/cron` chama o polling e processa a fila, mas só se o serviço
  // contínuo não estiver ativo naquela instância.
  COMMENT_POLL_ENABLED: bool(process.env['COMMENT_POLL_ENABLED'], true),
  COMMENT_POLL_INTERVAL_MS: intInRange(
    process.env['COMMENT_POLL_INTERVAL_MS'],
    120000,
    30000,
    3600000,
  ),
  COMMENT_POLL_MAX_MEDIA_PER_ACCOUNT: intInRange(
    process.env['COMMENT_POLL_MAX_MEDIA_PER_ACCOUNT'],
    25,
    1,
    100,
  ),
  COMMENT_POLL_MAX_PAGES: intInRange(process.env['COMMENT_POLL_MAX_PAGES'], 2, 1, 10),

  // Rotinas agendadas (Vercel Cron/scripts): /plan/expire-cron, /queue/cron e
  // /notifications/weekly-cron. Não é mais usado pelo webhook de pagamento
  // (o webhook Cakto tem segredo próprio em CAKTO_WEBHOOK_SECRET).
  PAYMENT_WEBHOOK_SECRET: process.env['PAYMENT_WEBHOOK_SECRET'] || '',
  // Segredo do Vercel Cron (Authorization: Bearer <CRON_SECRET>) para rotinas agendadas.
  CRON_SECRET: process.env['CRON_SECRET'] || '',

  // Webhook Cakto (docs/INTEGRACAO_CAKTO.md).
  // Vários segredos (um por webhook cadastrado no painel) separados por vírgula.
  CAKTO_WEBHOOK_SECRET: process.env['CAKTO_WEBHOOK_SECRET'] || '',
  // Aceita o `secret` do corpo como fallback quando NÃO há headers de assinatura
  // (default: true em desenvolvimento, false em PRODUCTION).
  CAKTO_ALLOW_BODY_SECRET: bool(process.env['CAKTO_ALLOW_BODY_SECRET'], !IS_PRODUCTION_ENV),
  // Tolerância (segundos) do X-Cakto-Timestamp (anti-replay) — faixa 30..900.
  CAKTO_WEBHOOK_TOLERANCE_SECONDS: intInRange(
    process.env['CAKTO_WEBHOOK_TOLERANCE_SECONDS'],
    300,
    30,
    900,
  ),
  // URL pública do webhook (diagnóstico/log) — opcional.
  CAKTO_WEBHOOK_URL: (process.env['CAKTO_WEBHOOK_URL'] || '').replace(/\/+$/, ''),
  // Retenção dos logs do webhook em dias (default 30; 0 desliga o expurgo).
  CAKTO_EVENTS_RETENTION_DAYS: nonNegativeInt(process.env['CAKTO_EVENTS_RETENTION_DAYS'], 30),

  // E-mails que sempre recebem o tipo admin (lista separada por vírgula).
  // Cadastro público nunca cria admin: a promoção só acontece por esta lista.
  ADMIN_EMAILS: process.env['ADMIN_EMAILS'] || 'pedroorf@gmail.com',
  // Quando true, qualquer admin fora de ADMIN_EMAILS volta a ser usuário comum.
  ADMIN_STRICT: bool(process.env['ADMIN_STRICT'], false),

  // E-mail transacional.
  SUPPORT_EMAIL: process.env['SUPPORT_EMAIL'] || 'contato@dmgo.com.br',
  SUPPORT_WHATSAPP: process.env['SUPPORT_WHATSAPP'] || '+55 (99) 98408-2145',
  SUPPORT_WHATSAPP_URL: process.env['SUPPORT_WHATSAPP_URL'] || 'https://wa.me/5599984082145',
  EMAIL_PROVIDER: (process.env['EMAIL_PROVIDER'] || '').toLowerCase(),
  RESEND_API_KEY: process.env['RESEND_API_KEY'] || '',
  EMAIL_FROM: process.env['EMAIL_FROM'] || 'DMGo <no-reply@dmgo.com.br>',

  SMTP_HOST: process.env['SMTP_HOST'] || '',
  SMTP_PORT,
  SMTP_USERNAME: process.env['SMTP_USERNAME'] || '',
  SMTP_PASSWORD: process.env['SMTP_PASSWORD'] || '',
  SMTP_FROM: process.env['SMTP_FROM'] || process.env['EMAIL_FROM'] || 'DMGo <no-reply@dmgo.com.br>',
  SMTP_SECURE: bool(process.env['SMTP_SECURE'], SMTP_PORT === 465),
}

export const isProduction = env.ENVIRONMENT === 'PRODUCTION'

if (isProduction && !env.JWT_KEY) {
  throw new Error('JWT_KEY é obrigatório quando ENVIRONMENT=PRODUCTION')
}
