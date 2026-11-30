import { randomUUID } from 'node:crypto'

/**
 * Zoho CPaaS (formerly ZeptoMail): transactional email over its HTTP API.
 *
 * Transactional only. Zoho does not allow marketing or bulk email on it, so the marketing
 * stream stays on Resend (see email-provider.ts). API reference:
 * https://www.zoho.com/cpaas/help/api/email-sending.html
 *
 * Environment:
 *   CPAAS_SEND_MAIL_TOKEN  the Agent's send mail token, with or without the "Zoho-enczapikey " prefix
 *   CPAAS_API_URL          optional; the host of your data centre, e.g. https://cpaas.zoho.eu/v1.1/email
 *   CPAAS_BOUNCE_ADDRESS   optional; a bounce (Return-Path) address verified under the Agent's domain
 */

const DEFAULT_API_URL = 'https://cpaas.zoho.com/v1.1/email'
const REQUEST_TIMEOUT_MS = 15_000

export interface CpaasAddress {
  address: string
  name?: string
}

export interface CpaasMessage {
  from: CpaasAddress
  to: CpaasAddress[]
  cc?: CpaasAddress[]
  bcc?: CpaasAddress[]
  replyTo?: CpaasAddress
  subject: string
  html?: string
  text?: string
  /** Extra MIME headers, e.g. List-Unsubscribe. Reserved headers (From, To, Subject...) are rejected by Zoho. */
  headers?: Record<string, string>
  /** Our own reference. Zoho echoes it in every webhook event, so it is what we match events on. */
  clientReference?: string
  bounceAddress?: string
  /** Both default to off: receipts and password links must not be rewritten for tracking. */
  trackClicks?: boolean
  trackOpens?: boolean
}

export interface CpaasResult {
  /** Zoho's id for the API request (logged for support tickets). */
  requestId: string | null
  /** The id stored as the message's providerId; webhook events carry it back as client_reference. */
  clientReference: string
}

export class CpaasError extends Error {
  readonly status: number
  readonly code: string | null
  constructor(status: number, code: string | null, message: string) {
    super(`CPAAS ${status}${code ? ` ${code}` : ''}: ${message}`)
    this.name = 'CpaasError'
    this.status = status
    this.code = code
  }
}

/** The send mail token without the "Zoho-enczapikey " prefix, or null when not configured. */
export function cpaasToken(): string | null {
  const raw = process.env.CPAAS_SEND_MAIL_TOKEN?.trim()
  if (!raw) return null
  return raw.replace(/^zoho-enczapikey\s+/i, '') || null
}

export function isCpaasConfigured(): boolean {
  return cpaasToken() !== null
}

/** Parses "Name <a@b.com>", '"Name" <a@b.com>' or "a@b.com". */
export function parseMailbox(input: string): CpaasAddress {
  const value = input.trim()
  const match = /^(.*)<([^<>]+)>\s*$/.exec(value)
  if (!match) return { address: value }
  const name = (match[1] ?? '').trim().replace(/^"(.*)"$/, '$1').trim()
  const address = (match[2] ?? '').trim()
  return name ? { address, name } : { address }
}

function recipient(entry: CpaasAddress) {
  return { email_address: { address: entry.address, ...(entry.name ? { name: entry.name } : {}) } }
}

/** The JSON body for POST /v1.1/email. Pure, so it can be tested without a network. */
export function buildCpaasPayload(message: CpaasMessage): Record<string, unknown> {
  if (message.to.length === 0) throw new Error('CPAAS message has no recipient')
  if (!message.html && !message.text) throw new Error('CPAAS message needs an html or text body')
  const bounceAddress = message.bounceAddress ?? process.env.CPAAS_BOUNCE_ADDRESS?.trim()
  const headers = message.headers && Object.keys(message.headers).length > 0 ? message.headers : undefined
  return {
    from: { address: message.from.address, ...(message.from.name ? { name: message.from.name } : {}) },
    to: message.to.map(recipient),
    ...(message.cc?.length ? { cc: message.cc.map(recipient) } : {}),
    ...(message.bcc?.length ? { bcc: message.bcc.map(recipient) } : {}),
    ...(message.replyTo ? { reply_to: [{ address: message.replyTo.address, ...(message.replyTo.name ? { name: message.replyTo.name } : {}) }] } : {}),
    subject: message.subject,
    ...(message.html ? { htmlbody: message.html } : {}),
    ...(message.text ? { textbody: message.text } : {}),
    ...(headers ? { mime_headers: headers } : {}),
    ...(bounceAddress ? { bounce_address: bounceAddress } : {}),
    client_reference: message.clientReference ?? `cpaas-${randomUUID()}`,
    track_clicks: message.trackClicks ?? false,
    track_opens: message.trackOpens ?? false,
  }
}

interface CpaasErrorBody {
  message?: unknown
  request_id?: unknown
  data?: { error_code?: unknown; message?: unknown } | unknown[]
  error?: { code?: unknown; message?: unknown; details?: Array<{ message?: unknown; target?: unknown }> }
}

function describeFailure(status: number, body: CpaasErrorBody | null, token: string): CpaasError {
  const data = body && !Array.isArray(body.data) ? body.data : undefined
  const redact = (value: string): string => value.split(token).join('[redacted]')
  const code = [body?.error?.code, data?.error_code].find((value) => typeof value === 'string') as string | undefined
  const detail = body?.error?.details?.find((entry) => typeof entry?.message === 'string')
  const message =
    [body?.error?.message, data?.message, body?.message].find((value) => typeof value === 'string') ?? 'request failed'
  const target = typeof detail?.target === 'string' ? ` (${detail.target}: ${String(detail.message)})` : ''
  return new CpaasError(status, code ? redact(code) : null, redact(`${String(message)}${target}`))
}

/** Sends one email through CPAAS. Throws CpaasError on a non-2xx answer. The token is never logged or thrown. */
export async function sendViaCpaas(message: CpaasMessage): Promise<CpaasResult> {
  const token = cpaasToken()
  if (!token) throw new Error('CPAAS_SEND_MAIL_TOKEN is not configured')
  const payload = buildCpaasPayload(message)
  const response = await fetch(process.env.CPAAS_API_URL?.trim() || DEFAULT_API_URL, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Zoho-enczapikey ${token}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const body = (await response.json().catch(() => null)) as CpaasErrorBody | null
  if (!response.ok) throw describeFailure(response.status, body, token)
  return {
    requestId: typeof body?.request_id === 'string' ? body.request_id : null,
    clientReference: payload.client_reference as string,
  }
}
