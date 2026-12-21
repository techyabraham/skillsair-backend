import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { logger } from './logger.js'

/**
 * Meta Conversions API: tells Meta about a first paid enrolment from the server, so ads optimise for
 * real enrolments even when the learner never comes back to the payment page (bank transfers,
 * closed tabs). The website's Pixel sends the same Purchase with the same event ID (the order
 * reference), and Meta counts it once.
 *
 * Only for visitors who accepted measurement cookies on the website (the same choice that loads the
 * Pixel). Nothing is sent while META_PIXEL_ID or META_CAPI_ACCESS_TOKEN is unset.
 */

/** What the website's checkout route sends with a payment start; stored on the order. */
export const adContextSchema = z.object({
  consent: z.boolean(),
  fbp: z.string().max(255).regex(/^fb\.\d\.\d+\.[\w.-]+$/).optional(),
  fbc: z.string().max(500).regex(/^fb\.\d\.\d+\.[\w.-]+$/).optional(),
  ip: z.string().max(64).refine((value) => isIP(value) !== 0).optional(),
  userAgent: z.string().max(512).optional(),
  sourceUrl: z.string().max(1000).url().optional(),
})

export type AdContext = z.infer<typeof adContextSchema>

/** Keeps only valid fields: a bad cookie value never blocks a payment. */
export function cleanAdContext(value: unknown): AdContext | undefined {
  if (!value || typeof value !== 'object') return undefined
  const input = value as Record<string, unknown>
  if (typeof input.consent !== 'boolean') return undefined
  const result: AdContext = { consent: input.consent }
  if (!input.consent) return result
  for (const key of ['fbp', 'fbc', 'ip', 'userAgent', 'sourceUrl'] as const) {
    const parsed = adContextSchema.shape[key].safeParse(input[key])
    if (parsed.success && parsed.data !== undefined) result[key] = parsed.data
  }
  return result
}

export function metaCapiConfigured(): boolean {
  return Boolean(process.env.META_PIXEL_ID && process.env.META_CAPI_ACCESS_TOKEN)
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export interface PurchaseInput {
  reference: string
  paidAt?: string | null
  amount: number
  currency: string
  email: string
  userId: number | string
  course?: { id: number | string; slug?: string | null; title?: string | null }
  adContext?: AdContext
}

export interface MetaEvent {
  event_name: 'Purchase'
  event_time: number
  event_id: string
  action_source: 'website'
  event_source_url?: string
  user_data: Record<string, string | string[]>
  custom_data: Record<string, unknown>
}

/** Null when the learner didn't accept measurement cookies or the browser details are missing. */
export function buildPurchaseEvent(input: PurchaseInput, now = Date.now()): MetaEvent | null {
  const context = input.adContext
  if (!context?.consent || !context.userAgent) return null
  const paidAt = input.paidAt ? Date.parse(input.paidAt) : NaN
  // Meta refuses events from the future or older than 7 days.
  const eventTime = Number.isFinite(paidAt) && paidAt <= now ? paidAt : now
  if (now - eventTime > 7 * 24 * 60 * 60 * 1000) return null
  const userData: Record<string, string | string[]> = {
    em: [sha256(input.email.trim().toLowerCase())],
    external_id: [sha256(String(input.userId))],
    client_user_agent: context.userAgent,
  }
  if (context.ip) userData.client_ip_address = context.ip
  if (context.fbp) userData.fbp = context.fbp
  if (context.fbc) userData.fbc = context.fbc
  const contentId = input.course ? String(input.course.slug || input.course.id) : undefined
  return {
    event_name: 'Purchase',
    event_time: Math.floor(eventTime / 1000),
    event_id: input.reference,
    action_source: 'website',
    ...(context.sourceUrl ? { event_source_url: context.sourceUrl } : {}),
    user_data: userData,
    custom_data: {
      currency: input.currency || 'NGN',
      value: Number(input.amount),
      order_id: input.reference,
      ...(contentId ? { content_ids: [contentId], content_type: 'product' } : {}),
      ...(input.course?.title ? { content_name: input.course.title } : {}),
    },
  }
}

export type CapiResult = { sent: true } | { sent: false; reason: string }

/** Never throws: an enrolment must not fail because Meta is unreachable. */
export async function sendPurchaseToMeta(input: PurchaseInput): Promise<CapiResult> {
  if (!metaCapiConfigured()) return { sent: false, reason: 'not_configured' }
  const event = buildPurchaseEvent(input)
  if (!event) return { sent: false, reason: input.adContext?.consent ? 'missing_browser_details' : 'no_consent' }
  const version = (process.env.META_GRAPH_VERSION || '25.0').replace(/^v/, '')
  const url = `https://graph.facebook.com/v${version}/${encodeURIComponent(process.env.META_PIXEL_ID as string)}/events`
  const body = {
    data: [event],
    ...(process.env.META_CAPI_TEST_EVENT_CODE ? { test_event_code: process.env.META_CAPI_TEST_EVENT_CODE } : {}),
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.META_CAPI_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      })
      if (response.ok) return { sent: true }
      const result = (await response.json().catch(() => null)) as { error?: { message?: string; code?: number } } | null
      if (response.status >= 500 && attempt === 1) continue
      logger.error({ status: response.status, code: result?.error?.code, message: result?.error?.message, reference: input.reference }, 'meta_capi_send_failed')
      return { sent: false, reason: `http_${response.status}` }
    } catch (err) {
      if (attempt === 1) continue
      logger.error({ err, reference: input.reference }, 'meta_capi_send_failed')
      return { sent: false, reason: 'network' }
    }
  }
  return { sent: false, reason: 'network' }
}
