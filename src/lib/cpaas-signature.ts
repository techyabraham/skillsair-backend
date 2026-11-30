import crypto from 'node:crypto'

/**
 * Zoho CPaaS signs every webhook with a `producer-signature` header:
 *
 *   ts=<ms since epoch>;s=<url-encoded base64 HMAC-SHA256>;s-algorithm=HmacSHA256
 *
 * The key is the Authentication Key set on the Agent's Webhooks tab. Zoho's reference code
 * signs the event JSON, which arrives as the value of a form-encoded body (name=<url-encoded json>),
 * so that is what is hashed. A body that is already plain JSON is hashed as it is.
 * https://www.zoho.com/zeptomail/help/webhooks.html#alink8
 */

/** Zoho leaves the freshness window to the receiver; ten minutes tolerates its retries and clock drift. */
export const CPAAS_SIGNATURE_TOLERANCE_MS = 10 * 60 * 1000

export function parseProducerSignature(header: string | null | undefined): { ts: number; s: string; algorithm: string } | null {
  if (!header) return null
  const parts: Record<string, string> = {}
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0) parts[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  const ts = Number(parts.ts)
  if (!Number.isFinite(ts) || !parts.s) return null
  return { ts: ts < 1e12 ? ts * 1000 : ts, s: parts.s, algorithm: parts['s-algorithm'] ?? 'HmacSHA256' }
}

/** The text that was signed: the JSON event, unwrapped from the form body when it is form-encoded. */
export function signedPayload(rawBody: string): string | null {
  const trimmed = rawBody.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return trimmed
  try {
    const decoded = decodeURIComponent(rawBody.replace(/\+/g, ' '))
    const index = decoded.indexOf('=')
    return index >= 0 ? decoded.slice(index + 1) : null
  } catch {
    return null
  }
}

export function signCpaasPayload(data: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(data, 'utf8').digest('base64')
}

/** Returns the signed event JSON when the signature and timestamp are valid, otherwise null. */
export function verifyCpaasWebhook(
  rawBody: string,
  header: string | null | undefined,
  secret: string | undefined,
  now: number = Date.now(),
): string | null {
  if (!secret) return null
  const signature = parseProducerSignature(header)
  if (!signature || signature.algorithm.toLowerCase() !== 'hmacsha256') return null
  if (Math.abs(now - signature.ts) > CPAAS_SIGNATURE_TOLERANCE_MS) return null
  const data = signedPayload(rawBody)
  if (data === null) return null
  let received: Buffer
  try {
    received = Buffer.from(decodeURIComponent(signature.s), 'base64')
  } catch {
    return null
  }
  const expected = Buffer.from(signCpaasPayload(data, secret), 'base64')
  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) return null
  return data
}
