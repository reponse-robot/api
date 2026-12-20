import crypto from 'node:crypto'

/**
 * Valida a assinatura `x-hub-signature-256` da Meta comparando em tempo constante.
 * Retorna false quando a assinatura ou o segredo estão ausentes.
 */
export function verifyMetaSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  appSecret: string | undefined,
): boolean {
  if (!rawBody || !signatureHeader || !appSecret) return false
  const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`
  const provided = signatureHeader.trim()
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** Assinatura HMAC usada nos testes e em integrações que simulam a Meta. */
export function signMetaPayload(rawBody: Buffer | string, appSecret: string): string {
  return `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`
}
