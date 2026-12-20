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

const SMTP_PORT = int(process.env['SMTP_PORT'], 587)

// Saltos de proxy confiados pelo Express (`trust proxy`). Em Vercel/atrás de um
// proxy reverso, 1 salto; use 0 para desligar, ou N para N proxies.
function trustProxySetting(raw: string | undefined): number | boolean {
  if (raw === undefined || raw === '') return 1
  if (/^\d+$/.test(raw.trim())) return Number(raw.trim())
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

export const env = {
  PORT: int(process.env['PORT'], 2222),
  ENVIRONMENT: process.env['ENVIRONMENT'] || 'DEVELOP',
  TRUST_PROXY: trustProxySetting(process.env['TRUST_PROXY']),
  JWT_KEY: process.env['JWT_KEY'] || '',
  JWT_EXPIRES_IN: process.env['JWT_EXPIRES_IN'] || '7d',

  MONGO_URI: process.env['MONGO_URI'] || '',
  MONGO_USER: process.env['MONGO_USER'] || '',
  MONGO_PASSWORD: process.env['MONGO_PASSWORD'] || '',
  MONGO_URL: process.env['MONGO_URL'] || '',
  MONGO_ENVIRONMENT: process.env['MONGO_ENVIRONMENT'] || 'comentou',

  APP_URL: process.env['FRONT_URL'] || process.env['APP_URL'] || 'http://localhost:5173',
  CORS_ORIGINS: process.env['CORS_ORIGINS'] || process.env['FRONT_URL'] || '',

  // Domínio curto usado nos links de rastreamento (/r/:slug). Por padrão
  // aponta para a própria API; em produção use um subdomínio apontando para a API.
  SHORT_DOMAIN: (
    process.env['SHORT_DOMAIN'] ||
    process.env['API_PUBLIC_URL'] ||
    `http://localhost:${int(process.env['PORT'], 2222)}`
  ).replace(/\/$/, ''),
  // Sal usado para gerar o hash do IP nos cliques (nunca guardamos o IP puro).
  CLICK_IP_SALT: process.env['CLICK_IP_SALT'] || process.env['JWT_KEY'] || 'comentou-dev-salt',

  // Chave AES-256-GCM para criptografar tokens das contas sociais (64 hex ou base64 de 32 bytes).
  TOKEN_ENCRYPTION_KEY: process.env['TOKEN_ENCRYPTION_KEY'] || '',

  // Meta (Instagram/Facebook) — webhook oficial e Graph API.
  META_APP_SECRET: process.env['META_APP_SECRET'] || '',
  META_VERIFY_TOKEN: process.env['META_VERIFY_TOKEN'] || '',
  META_GRAPH_VERSION: process.env['META_GRAPH_VERSION'] || 'v21.0',
  META_GRAPH_BASE_URL: (process.env['META_GRAPH_BASE_URL'] || 'https://graph.facebook.com').replace(/\/$/, ''),
  META_GRAPH_ENABLED: bool(process.env['META_GRAPH_ENABLED'], true),

  // Fila FIFO (MongoDB) em lotes de 100.
  QUEUE_BATCH_SIZE: int(process.env['QUEUE_BATCH_SIZE'], 100),
  QUEUE_IDLE_MS: int(process.env['QUEUE_IDLE_MS'], 2000),
  QUEUE_CYCLE_MS: int(process.env['QUEUE_CYCLE_MS'], 200),
  QUEUE_MAX_ATTEMPTS: int(process.env['QUEUE_MAX_ATTEMPTS'], 3),
  QUEUE_LOCK_TIMEOUT_MS: int(process.env['QUEUE_LOCK_TIMEOUT_MS'], 5 * 60 * 1000),
  QUEUE_WORKER_ENABLED: bool(process.env['QUEUE_WORKER_ENABLED'], true),

  // Segredo compartilhado com o gateway de pagamento (header x-webhook-secret
  // ou campo `secret` no corpo, como a Cakto envia).
  PAYMENT_WEBHOOK_SECRET:
    process.env['PAYMENT_WEBHOOK_SECRET'] || process.env['WEBHOOK_CAKTO_PASS'] || '',
  // Segredo do Vercel Cron (Authorization: Bearer <CRON_SECRET>) para rotinas agendadas.
  CRON_SECRET: process.env['CRON_SECRET'] || '',

  // IDs dos produtos da Cakto que dão direito a cada plano (opcional).
  CAKTO_PRODUCT_CRIADOR_ID:
    process.env['CAKTO_PRODUCT_CRIADOR_ID'] || process.env['CAKTO_PRODUCT_BASIC_ID'] || '',
  CAKTO_PRODUCT_PRO_ID: process.env['CAKTO_PRODUCT_PRO_ID'] || '',
  CAKTO_PRODUCT_AGENCIA_ID: process.env['CAKTO_PRODUCT_AGENCIA_ID'] || '',

  // E-mails que sempre recebem o tipo admin (lista separada por vírgula).
  // Cadastro público nunca cria admin: a promoção só acontece por esta lista.
  ADMIN_EMAILS: process.env['ADMIN_EMAILS'] || 'pedroorf@gmail.com',
  // Quando true, qualquer admin fora de ADMIN_EMAILS volta a ser usuário comum.
  ADMIN_STRICT: bool(process.env['ADMIN_STRICT'], false),

  // E-mail transacional.
  SUPPORT_EMAIL: process.env['SUPPORT_EMAIL'] || 'contato@comentou.app.br',
  EMAIL_PROVIDER: (process.env['EMAIL_PROVIDER'] || '').toLowerCase(),
  RESEND_API_KEY: process.env['RESEND_API_KEY'] || '',
  EMAIL_FROM: process.env['EMAIL_FROM'] || 'Comentou <no-reply@comentou.app.br>',

  SMTP_HOST: process.env['SMTP_HOST'] || '',
  SMTP_PORT,
  SMTP_USERNAME: process.env['SMTP_USERNAME'] || '',
  SMTP_PASSWORD: process.env['SMTP_PASSWORD'] || '',
  SMTP_FROM: process.env['SMTP_FROM'] || process.env['EMAIL_FROM'] || 'Comentou <no-reply@comentou.app.br>',
  SMTP_SECURE: bool(process.env['SMTP_SECURE'], SMTP_PORT === 465),
}

export const isProduction = env.ENVIRONMENT === 'PRODUCTION'

if (isProduction && !env.JWT_KEY) {
  throw new Error('JWT_KEY é obrigatório quando ENVIRONMENT=PRODUCTION')
}
