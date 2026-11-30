import type { Endpoint, PayloadRequest } from 'payload'
import { asyncHandler, jsonResponse } from '../../middleware/validate.js'
import { emailWebhookRateLimiter } from '../../lib/rate-limiter.js'
import { verifyCpaasWebhook } from '../../lib/cpaas-signature.js'
import { logger, logSecurityEvent } from '../../lib/logger.js'
import { markMessageOutcome } from '../../lib/lifecycle/attribution.js'
import { markEngaged, markMessage, suppress } from './webhook.js'

/**
 * POST /api/email/cpaas-webhook: Zoho CPaaS (formerly ZeptoMail) events for the transactional
 * stream, signed with the Agent's Authentication Key (CPAAS_WEBHOOK_AUTH_KEY).
 *
 * Same rules as the Resend webhook (webhook.ts):
 * - a hard bounce suppresses the address on every user and lead that has it;
 * - a feedback-loop complaint suppresses it and is recorded on the message;
 * - a soft bounce is ignored (the mailbox is full or briefly unavailable);
 * - a click counts as engagement, an open is recorded on the message only.
 * Events are matched to our message log by client_reference, which is the providerId that
 * sendEmail returned. Every update is safe to repeat, so retries are harmless.
 *
 * Setup: Agent > Webhooks > add this URL, tick Hard bounced, Soft bounced and Feedback loop
 * (Open and Click only if you turn tracking on), and set the same Authentication Key.
 */

interface Mailbox {
  email_address?: { address?: string }
}

interface CpaasEventMessage {
  email_info?: { client_reference?: string; object?: string; to?: Mailbox[] }
  event_data?: { object?: string; details?: unknown }
  request_id?: string
}

interface CpaasWebhookBody {
  event_name?: string | string[]
  event_message?: CpaasEventMessage[]
}

export type CpaasEventKind = 'hard_bounce' | 'soft_bounce' | 'complaint' | 'open' | 'click' | 'other'

export interface CpaasEvent {
  kind: CpaasEventKind
  providerId: string | undefined
  emails: string[]
  at: string
}

/** Zoho names the feedback-loop event differently in different places, so accept the known spellings. */
const COMPLAINT_NAMES = new Set(['fbl_complaint', 'feedback_loop', 'feedbackloop', 'fbl'])

function normalise(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : ''
}

function kindOf(name: string, message: CpaasEventMessage): CpaasEventKind {
  const names = [name, normalise(message.email_info?.object), normalise(message.event_data?.object)]
  if (names.includes('hardbounce') || names.includes('hard_bounce')) return 'hard_bounce'
  if (names.includes('softbounce') || names.includes('soft_bounce')) return 'soft_bounce'
  if (names.some((value) => COMPLAINT_NAMES.has(value))) return 'complaint'
  if (names.includes('email_open')) return 'open'
  if (names.includes('email_link_click')) return 'click'
  return 'other'
}

function addresses(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list
    .map((entry) => (entry as Mailbox)?.email_address?.address)
    .filter((address): address is string => typeof address === 'string')
    .map((address) => address.trim().toLowerCase())
    .filter((address) => address.includes('@'))
}

/** The affected recipients: the bounced address when Zoho names it, otherwise the email's recipients. */
function recipientsOf(message: CpaasEventMessage): string[] {
  const details = message.event_data?.details
  const entries = Array.isArray(details) ? details : details ? [details] : []
  const named: string[] = []
  for (const entry of entries as Array<Record<string, unknown>>) {
    for (const key of ['bounced_recipient', 'fblFrom']) {
      const value = entry?.[key]
      if (typeof value === 'string' && value.includes('@')) named.push(value.trim().toLowerCase())
    }
  }
  const to = addresses(message.email_info?.to)
  return [...new Set(named.length > 0 ? named : to)]
}

function eventTime(message: CpaasEventMessage): string {
  const details = message.event_data?.details
  const entry = (Array.isArray(details) ? details[0] : details) as Record<string, unknown> | undefined
  for (const key of ['modified_time', 'time']) {
    const value = entry?.[key]
    if (typeof value === 'string' || typeof value === 'number') {
      const parsed = Date.parse(String(value))
      if (!Number.isNaN(parsed)) return new Date(parsed).toISOString()
    }
  }
  return new Date().toISOString()
}

/** Turns a CPAAS webhook body into plain events. Pure, so it can be tested without Payload. */
export function parseCpaasEvents(body: CpaasWebhookBody): CpaasEvent[] {
  const names = Array.isArray(body.event_name) ? body.event_name : [body.event_name]
  const name = normalise(names[0])
  return (body.event_message ?? []).map((message) => ({
    kind: kindOf(name, message),
    providerId: message.email_info?.client_reference || undefined,
    emails: recipientsOf(message),
    at: eventTime(message),
  }))
}

async function handle(req: PayloadRequest): Promise<Response> {
  await emailWebhookRateLimiter.check(req)
  const rawBody = typeof req.text === 'function' ? await req.text() : ''
  const data = verifyCpaasWebhook(rawBody, req.headers.get('producer-signature'), process.env.CPAAS_WEBHOOK_AUTH_KEY)
  if (data === null) {
    logSecurityEvent('webhook_signature_failure', { provider: 'cpaas' })
    return jsonResponse({ success: false, error: { code: 'AUTH_REQUIRED', message: 'Invalid signature' } }, 401)
  }

  let body: CpaasWebhookBody
  try {
    body = JSON.parse(data) as CpaasWebhookBody
  } catch {
    return jsonResponse({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid JSON' } }, 400)
  }

  for (const event of parseCpaasEvents(body)) {
    switch (event.kind) {
      case 'hard_bounce': {
        let updated = 0
        for (const email of event.emails) updated += await suppress(req.payload, email, 'bounced')
        logger.warn({ providerId: event.providerId, records: updated, provider: 'cpaas' }, 'email_hard_bounce_suppressed')
        break
      }
      case 'complaint': {
        let updated = 0
        for (const email of event.emails) updated += await suppress(req.payload, email, 'complained')
        await markMessageOutcome(req.payload, { providerId: event.providerId }, 'complainedAt')
        logger.warn({ providerId: event.providerId, records: updated, provider: 'cpaas' }, 'email_complaint_suppressed')
        break
      }
      case 'click': {
        const personKey = await markMessage(req.payload, event.providerId, 'clickedAt', event.at)
        await markEngaged(req.payload, personKey, event.emails, event.at)
        break
      }
      case 'open':
        await markMessage(req.payload, event.providerId, 'openedAt', event.at)
        break
      default:
        break
    }
  }
  return jsonResponse({ success: true })
}

export const cpaasWebhookEndpoint: Endpoint = { path: '/email/cpaas-webhook', method: 'post', handler: asyncHandler(handle) }
