import type { Field, Payload, Where } from 'payload'
import { z } from 'zod'

/**
 * Where a person came from (docs/SOURCES.md). The website keeps two visits in first-party cookies:
 * the first visit that brought them (90 days) and the latest visit that came from somewhere (an ad,
 * a link with tracking tags, another site). Both are sent with an application, a sign-up and a
 * checkout, and stored on leads, users, orders and enrolments as the same set of fields.
 */

const touchSchema = z.object({
  url: z.string().trim().max(1500).optional(),
  referrer: z.string().trim().max(1000).optional(),
  at: z.string().trim().max(40).optional(),
})

export const cameFromSchema = z
  .object({ first: touchSchema.optional(), last: touchSchema.optional() })
  .optional()

export type CameFromInput = z.infer<typeof cameFromSchema>

export interface CameFromData {
  cameFrom?: string | null
  cameFromCampaign?: string | null
  cameFromAd?: string | null
  firstLink?: string | null
  firstReferrer?: string | null
  firstVisitAt?: string | null
  latestFrom?: string | null
  latestCampaign?: string | null
  latestAd?: string | null
  latestLink?: string | null
  latestReferrer?: string | null
  latestVisitAt?: string | null
}

export const CAME_FROM_KEYS = [
  'cameFrom', 'cameFromCampaign', 'cameFromAd', 'firstLink', 'firstReferrer', 'firstVisitAt',
  'latestFrom', 'latestCampaign', 'latestAd', 'latestLink', 'latestReferrer', 'latestVisitAt',
] as const

/** Well-known sources, by tracking tag or by referring site. */
const NAMED: Array<{ name: string; tags: string[]; hosts: RegExp }> = [
  { name: 'Facebook', tags: ['facebook', 'fb', 'meta'], hosts: /(^|\.)(facebook\.com|fb\.com|fb\.me)$/ },
  { name: 'Instagram', tags: ['instagram', 'ig'], hosts: /(^|\.)instagram\.com$/ },
  { name: 'WhatsApp', tags: ['whatsapp', 'wa'], hosts: /(^|\.)(whatsapp\.com|wa\.me)$|^l\.wl\.co$/ },
  { name: 'Google', tags: ['google', 'adwords'], hosts: /(^|\.)google\.[a-z.]+$/ },
  { name: 'Bing', tags: ['bing'], hosts: /(^|\.)bing\.com$/ },
  { name: 'YouTube', tags: ['youtube', 'yt'], hosts: /(^|\.)(youtube\.com|youtu\.be)$/ },
  { name: 'TikTok', tags: ['tiktok'], hosts: /(^|\.)tiktok\.com$/ },
  { name: 'X (Twitter)', tags: ['twitter', 'x'], hosts: /(^|\.)(twitter\.com|x\.com|t\.co)$/ },
  { name: 'LinkedIn', tags: ['linkedin'], hosts: /(^|\.)(linkedin\.com|lnkd\.in)$/ },
  { name: 'Telegram', tags: ['telegram'], hosts: /(^|\.)(telegram\.org|t\.me)$/ },
  { name: 'ChatGPT', tags: ['chatgpt', 'openai'], hosts: /(^|\.)(chatgpt\.com|openai\.com)$/ },
  { name: 'Email', tags: ['email', 'newsletter', 'zoho', 'resend'], hosts: /^(mail\.google\.com|outlook\.live\.com)$/ },
]

const PAID = /^(cpc|ppc|paid|paid_social|paidsocial|ads?|display|cpm)$/i

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).host.toLowerCase().replace(/^www\./, '')
  } catch {
    return null
  }
}

function params(url: string | null | undefined): URLSearchParams {
  if (!url) return new URLSearchParams()
  try {
    return new URL(url, 'https://skillsair.com').searchParams
  } catch {
    return new URLSearchParams()
  }
}

function clip(value: string | null | undefined, max: number): string | null {
  const text = (value ?? '').trim()
  return text ? text.slice(0, max) : null
}

export interface Described {
  from: string
  campaign: string | null
  ad: string | null
}

/**
 * A readable source for a visit: the tracking tag if there is one ("Facebook · paid"), otherwise
 * the referring site ("Google · search"), an ad click id, or "Direct" (typed the address, a saved
 * link, or an app that hides where the visit came from).
 */
export function describeVisit(input: {
  url?: string | null
  referrer?: string | null
  utm?: { source?: string | null; medium?: string | null; campaign?: string | null; content?: string | null } | null
}): Described {
  const q = params(input.url)
  const source = clip(input.utm?.source ?? q.get('utm_source'), 100)
  const medium = clip(input.utm?.medium ?? q.get('utm_medium'), 60)
  const campaign = clip(input.utm?.campaign ?? q.get('utm_campaign'), 200)
  const ad = clip(input.utm?.content ?? q.get('utm_content'), 200)
  const refHost = hostOf(input.referrer)
  const ownSite = refHost !== null && /(^|\.)skillsair\.com$/.test(refHost)

  let from: string
  if (source) {
    const lower = source.toLowerCase()
    const named = NAMED.find((n) => n.tags.includes(lower))
    from = named?.name ?? source
    if (medium) from += PAID.test(medium) ? ' · paid' : ` · ${medium.toLowerCase()}`
  } else if (q.get('fbclid')) {
    from = refHost && /instagram/.test(refHost) ? 'Instagram' : 'Facebook'
  } else if (q.get('gclid') || q.get('gbraid') || q.get('wbraid')) {
    from = 'Google · paid'
  } else if (refHost && !ownSite) {
    const named = NAMED.find((n) => n.hosts.test(refHost))
    if (named) from = ['Google', 'Bing'].includes(named.name) ? `${named.name} · search` : named.name
    else from = refHost
  } else {
    from = 'Direct'
  }
  return { from: from.slice(0, 120), campaign, ad }
}

function validDate(value: string | null | undefined): string | null {
  if (!value) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

/** Only web links are kept (an app's own scheme or script text is dropped). */
function webLink(value: string | null | undefined, max: number): string | null {
  const text = clip(value, max)
  if (!text) return null
  return /^https?:\/\//i.test(text) ? text : null
}

/** The stored fields for what the website sent. Empty when it sent nothing usable. */
export function cameFromData(input: CameFromInput): CameFromData {
  if (!input) return {}
  const out: CameFromData = {}
  const first = input.first
  if (first && (first.url || first.referrer)) {
    const link = webLink(first.url, 1500)
    const referrer = webLink(first.referrer, 1000)
    const d = describeVisit({ url: link, referrer })
    Object.assign(out, { cameFrom: d.from, cameFromCampaign: d.campaign, cameFromAd: d.ad, firstLink: link, firstReferrer: referrer, firstVisitAt: validDate(first.at) })
  }
  const last = input.last
  if (last && (last.url || last.referrer)) {
    const link = webLink(last.url, 1500)
    const referrer = webLink(last.referrer, 1000)
    const d = describeVisit({ url: link, referrer })
    Object.assign(out, { latestFrom: d.from, latestCampaign: d.campaign, latestAd: d.ad, latestLink: link, latestReferrer: referrer, latestVisitAt: validDate(last.at) })
  }
  // A visit before this release kept no latest visit: the first one is also the latest.
  if (out.cameFrom && !out.latestFrom) {
    Object.assign(out, { latestFrom: out.cameFrom, latestCampaign: out.cameFromCampaign, latestAd: out.cameFromAd, latestLink: out.firstLink, latestReferrer: out.firstReferrer, latestVisitAt: out.firstVisitAt })
  }
  return out
}

/** What an applicant record from before this release says (tags, referring site, landing page). */
export function legacyLeadCameFrom(lead: {
  utm?: { source?: string | null; medium?: string | null; campaign?: string | null; content?: string | null } | null
  referrer?: string | null
  landingPath?: string | null
}): CameFromData {
  const utm = lead.utm ?? {}
  const hasAny = Boolean(utm.source || utm.medium || utm.campaign || utm.content || lead.referrer || lead.landingPath)
  if (!hasAny) return {}
  if (lead.landingPath === 'whatsapp' && !utm.source && !lead.referrer) return { cameFrom: 'WhatsApp chat', latestFrom: 'WhatsApp chat' }
  const d = describeVisit({ referrer: lead.referrer, utm })
  const path = lead.landingPath && lead.landingPath.startsWith('/') ? lead.landingPath : null
  const link = path ? rebuildLink(path, utm) : null
  const referrer = clip(lead.referrer, 1000)
  return { cameFrom: d.from, cameFromCampaign: d.campaign, cameFromAd: d.ad, firstLink: link, firstReferrer: referrer, latestFrom: d.from, latestCampaign: d.campaign, latestAd: d.ad, latestLink: link, latestReferrer: referrer }
}

/** The landing page with its tracking tags put back (older records kept them apart). */
function rebuildLink(path: string, utm: Record<string, string | null | undefined>): string {
  const url = new URL(path, 'https://skillsair.com')
  for (const key of ['source', 'medium', 'campaign', 'content'] as const) {
    if (utm[key]) url.searchParams.set(`utm_${key}`, String(utm[key]))
  }
  return url.toString()
}

export function hasCameFrom(data: Record<string, unknown> | null | undefined): boolean {
  return Boolean(data && (data.cameFrom || data.latestFrom))
}

export function pickCameFrom(doc: Record<string, unknown> | null | undefined): CameFromData {
  const out: CameFromData = {}
  if (!doc) return out
  for (const key of CAME_FROM_KEYS) {
    const value = doc[key]
    if (typeof value === 'string' && value) (out as Record<string, string>)[key] = value
  }
  return out
}

/** Fill only what is empty, so the first visit is never overwritten by a later one. */
export function mergeCameFrom(target: Record<string, unknown>, source: CameFromData, opts: { latest?: 'replace' | 'keep' } = {}): void {
  const firstKeys = ['cameFrom', 'cameFromCampaign', 'cameFromAd', 'firstLink', 'firstReferrer', 'firstVisitAt'] as const
  const latestKeys = ['latestFrom', 'latestCampaign', 'latestAd', 'latestLink', 'latestReferrer', 'latestVisitAt'] as const
  if (!target.cameFrom && source.cameFrom) for (const key of firstKeys) target[key] = source[key] ?? null
  if (source.latestFrom && (opts.latest === 'replace' || !target.latestFrom)) for (const key of latestKeys) target[key] = source[key] ?? null
}

/** The applicant record for an account: linked to it, or the same email. */
async function leadFor(payload: Payload, userId: number | string | null, email: string | null): Promise<Record<string, unknown> | null> {
  const or: Where[] = []
  if (userId !== null && userId !== undefined) or.push({ user: { equals: userId } })
  if (email) or.push({ email: { equals: email.toLowerCase() } })
  if (!or.length) return null
  const found = await payload.find({ collection: 'leads', where: { or }, sort: 'createdAt', limit: 1, depth: 0, overrideAccess: true })
  return (found.docs[0] as unknown as Record<string, unknown>) ?? null
}

/** Where an account came from: its own fields, else its applicant record (new fields, else older ones). */
export async function cameFromForUser(payload: Payload, userId: number | string, email?: string | null): Promise<CameFromData> {
  const user = (await payload.findByID({ collection: 'users', id: userId, depth: 0, overrideAccess: true }).catch(() => null)) as Record<string, unknown> | null
  const own = pickCameFrom(user)
  if (own.cameFrom) return own
  const lead = await leadFor(payload, userId, email ?? (typeof user?.email === 'string' ? user.email : null))
  if (!lead) return own
  const fromLead = hasCameFrom(lead) ? pickCameFrom(lead) : legacyLeadCameFrom(lead as Parameters<typeof legacyLeadCameFrom>[0])
  const merged: Record<string, unknown> = { ...own }
  mergeCameFrom(merged, fromLead)
  return merged as CameFromData
}

export { leadFor as findLeadForCameFrom }

/** The Studio fields: one collapsible, read-only, the same on every collection. */
export function cameFromFields(): Field {
  // Written only by the server (Local API with overrideAccess); never through the REST API.
  const locked = { create: () => false, update: () => false }
  const link = (name: string, label: string, description?: string): Field => ({
    name,
    label,
    type: 'text',
    access: locked,
    admin: { readOnly: true, description, components: { Cell: '/src/admin/cells/cells#LinkCell' } },
  })
  const text = (name: string, label: string, description?: string): Field => ({ name, label, type: 'text', access: locked, admin: { readOnly: true, description } })
  const date = (name: string, label: string): Field => ({ name, label, type: 'date', access: locked, admin: { readOnly: true, date: { pickerAppearance: 'dayAndTime' } } })
  return {
    type: 'collapsible',
    label: 'Where they came from',
    admin: { initCollapsed: false, description: 'Recorded by the website: the first visit that brought them, and their latest visit from an ad, a tagged link or another site before this record was made.' },
    fields: [
      { type: 'row', fields: [text('cameFrom', 'Came from', 'First visit: tracking tag, referring site, or Direct.'), text('cameFromCampaign', 'Campaign'), text('cameFromAd', 'Ad / post')] },
      link('firstLink', 'First link', 'The exact page and link of their first visit.'),
      link('firstReferrer', 'Site before the first visit'),
      date('firstVisitAt', 'First visit'),
      { type: 'row', fields: [text('latestFrom', 'Latest from', 'The most recent visit from an ad, a tagged link or another site.'), text('latestCampaign', 'Latest campaign'), text('latestAd', 'Latest ad / post')] },
      link('latestLink', 'Latest link'),
      link('latestReferrer', 'Site before the latest visit'),
      date('latestVisitAt', 'Latest visit'),
    ],
  }
}
