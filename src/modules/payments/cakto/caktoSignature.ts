import crypto from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { env } from '../../../config/env.ts'

// ============================================================================
// Autenticidade do webhook da Cakto (docs/INTEGRACAO_CAKTO.md).
//
// PRIMÁRIO (recomendado): HMAC nos headers
//   X-Cakto-Timestamp  = unix time (segundos)
//   X-Cakto-Signature  = "v1=<hmac_sha256(secret, "{timestamp}.{" + rawBody)}>"
// O digest usa o corpo CRU (bytes recebidos) — reserializar o JSON invalida.
//
// SECUNDÁRIO (fallback): `secret` no corpo da entrega (a Cakto sempre envia).
// Só é aceito quando NÃO há headers de assinatura na requisição e quando
// `CAKTO_ALLOW_BODY_SECRET` está ligado (default true em dev, false em prod).
//
// Comparações SEMPRE em tempo constante; o segredo nunca é logado nem
// persistido. Sem `CAKTO_WEBHOOK_SECRET` o webhook responde 503 (fail-closed).
// ============================================================================

export interface CaktoSignatureResult {
  ok: boolean
  reason: string
}

export interface CaktoAuthOptions {
  /** Valor cru de `CAKTO_WEBHOOK_SECRET` (default: env). */
  secretsRaw?: string | undefined
  /** Default: `env.CAKTO_ALLOW_BODY_SECRET`. */
  allowBodySecret?: boolean | undefined
  /** Default: `env.CAKTO_WEBHOOK_TOLERANCE_SECONDS`. */
  toleranceSeconds?: number | undefined
  /** Relógio injetável para testes (default: Date.now()). */
  nowMs?: number | undefined
}

export type CaktoAuthDecision =
  | { ok: true; method: 'hmac' | 'body-secret'; reason: string }
  | { ok: false; status: 401 | 503; reason: string }

function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8')
  const bufferB = Buffer.from(b, 'utf8')
  return bufferA.length === bufferB.length && crypto.timingSafeEqual(bufferA, bufferB)
}

/** Vários webhooks cadastrados no painel = segredos separados por vírgula. */
export function parseCaktoSecrets(raw: string | undefined | null): string[] {
  return String(raw ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter(Boolean)
}

function configuredSecrets(options: CaktoAuthOptions): string[] {
  const raw = options.secretsRaw === undefined ? env.CAKTO_WEBHOOK_SECRET : options.secretsRaw
  return parseCaktoSecrets(raw)
}

/** `true` quando ao menos um segredo está configurado. */
export function hasCaktoWebhookSecret(secretsRaw?: string): boolean {
  const raw = secretsRaw === undefined ? env.CAKTO_WEBHOOK_SECRET : secretsRaw
  return parseCaktoSecrets(raw).length > 0
}

/** Hash da assinatura (diagnóstico/auditoria sem guardar o segredo). */
export function hashSignature(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 32)
}

function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name]
  return typeof value === 'string' ? value.trim() : ''
}

/** Comparação em tempo constante entre o `secret` do corpo e os configurados. */
export function verifyCaktoBodySecret(
  parsedBody: unknown,
  options: CaktoAuthOptions = {},
): CaktoSignatureResult {
  const secrets = configuredSecrets(options)
  if (secrets.length === 0) return { ok: false, reason: 'secret-not-configured' }

  const allowBodySecret = options.allowBodySecret ?? env.CAKTO_ALLOW_BODY_SECRET
  if (!allowBodySecret) return { ok: false, reason: 'body-secret-disabled' }

  const body = parsedBody as { secret?: unknown } | null
  const provided = typeof body?.secret === 'string' ? body.secret : ''
  if (!provided) return { ok: false, reason: 'missing-body-secret' }

  return secrets.some((secret) => safeEqual(secret, provided))
    ? { ok: true, reason: 'body-secret' }
    : { ok: false, reason: 'invalid-body-secret' }
}

/**
 * Verifica a assinatura HMAC do header. Usa o corpo CRU (Buffer) — o chamador
 * deve montar a rota com `express.raw({ type: () => true })`.
 */
export function verifyCaktoSignature(
  rawBody: Buffer,
  headers: IncomingHttpHeaders,
  options: CaktoAuthOptions = {},
): CaktoSignatureResult {
  const secrets = configuredSecrets(options)
  if (secrets.length === 0) return { ok: false, reason: 'secret-not-configured' }

  const signatureHeader = headerValue(headers, 'x-cakto-signature')
  const timestampHeader = headerValue(headers, 'x-cakto-timestamp')
  if (!signatureHeader) return { ok: false, reason: 'missing-signature' }
  if (!timestampHeader) return { ok: false, reason: 'missing-timestamp' }

  const timestamp = Number(timestampHeader)
  if (!Number.isFinite(timestamp) || timestamp <= 0) return { ok: false, reason: 'invalid-timestamp' }

  // Aceita epoch em segundos ou milissegundos (tolerância anti-replay).
  const nowMs = options.nowMs ?? Date.now()
  const toleranceSeconds = options.toleranceSeconds ?? env.CAKTO_WEBHOOK_TOLERANCE_SECONDS
  const timestampMs = timestamp > 1e12 ? timestamp : timestamp * 1000
  if (Math.abs(nowMs - timestampMs) > toleranceSeconds * 1000) {
    return { ok: false, reason: 'timestamp-out-of-tolerance' }
  }

  // O prefixo `v1=` versiona o algoritmo; um futuro `v2` pode vir separado por
  // vírgula — comparamos a versão que conhecemos.
  const provided = signatureHeader
    .split(',')
    .map((part) => part.trim())
    .find((part) => part.startsWith('v1='))
    ?.slice(3)
  if (!provided) return { ok: false, reason: 'unsupported-signature-version' }

  const matched = secrets.some((secret) => {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestampHeader}.`)
      .update(rawBody)
      .digest('hex')
    return safeEqual(expected, provided)
  })

  return matched ? { ok: true, reason: 'hmac' } : { ok: false, reason: 'invalid-signature' }
}

/**
 * Decisão completa de autenticação do webhook:
 * sem segredo configurado → 503; HMAC válido → aceita; senão tenta o `secret`
 * do corpo (se permitido); qualquer falha → 401.
 */
export function authenticateCaktoRequest(
  input: { rawBody: Buffer; headers: IncomingHttpHeaders; parsedBody: unknown },
  options: CaktoAuthOptions = {},
): CaktoAuthDecision {
  if (!hasCaktoWebhookSecret(options.secretsRaw)) {
    return { ok: false, status: 503, reason: 'secret-not-configured' }
  }

  const hmac = verifyCaktoSignature(input.rawBody, input.headers, options)
  if (hmac.ok) return { ok: true, method: 'hmac', reason: hmac.reason }

  // Se o remetente mandou headers de assinatura (mesmo inválidos/expirados),
  // NUNCA cai no fallback do corpo: assinatura presente precisa ser válida.
  const headersPresent = Boolean(
    headerValue(input.headers, 'x-cakto-signature') ||
      headerValue(input.headers, 'x-cakto-timestamp'),
  )
  if (headersPresent) return { ok: false, status: 401, reason: hmac.reason }

  const bodySecret = verifyCaktoBodySecret(input.parsedBody, options)
  if (bodySecret.ok) return { ok: true, method: 'body-secret', reason: bodySecret.reason }

  return { ok: false, status: 401, reason: bodySecret.reason }
}
