/**
 * Pulse "Where they came from" (docs/SOURCES.md): every applicant, account and enrolment in a
 * period with the visit that brought them (first) and their latest visit before it, plus totals
 * by source and by campaign. Admins only (the endpoint checks); read-only.
 */
import type { Payload } from 'payload'
import { sql } from '@payloadcms/db-postgres'
import { pulseBounds } from './pulse-core.js'
import { legacyLeadCameFrom } from './came-from.js'

type Row = Record<string, unknown>
type SQLQuery = ReturnType<typeof sql>

async function query<T extends Row = Row>(payload: Payload, statement: SQLQuery): Promise<T[]> {
  const db = payload.db as unknown as { drizzle: { execute: (q: SQLQuery) => Promise<{ rows: T[] }> } }
  return (await db.drizzle.execute(statement)).rows
}

export const SOURCE_PERIODS = ['today', '7d', 'month', '30d', 'all'] as const
export type SourcePeriod = (typeof SOURCE_PERIODS)[number]
export const SOURCE_KINDS = ['all', 'applicant', 'account', 'enrolment'] as const
export type SourceKind = (typeof SOURCE_KINDS)[number]

export const ROW_LIMIT = 1500
const DAY = 24 * 3600 * 1000

export interface SourceRow {
  kind: 'applicant' | 'account' | 'enrolment'
  at: string
  name: string
  email: string | null
  /** Applicants: the form. Enrolments: the programme. */
  detail: string | null
  amount: number | null
  from: string
  campaign: string | null
  ad: string | null
  firstLink: string | null
  referrer: string | null
  firstVisitAt: string | null
  latestFrom: string | null
  latestCampaign: string | null
  latestAd: string | null
  latestLink: string | null
  latestVisitAt: string | null
}

export interface SourceTotal { from: string; applicant: number; account: number; enrolment: number }
export interface CampaignTotal { from: string; campaign: string; ad: string | null; applicant: number; account: number; enrolment: number }

export interface SourcesResult {
  period: SourcePeriod
  since: string | null
  totals: SourceTotal[]
  campaigns: CampaignTotal[]
  rows: SourceRow[]
  truncated: boolean
}

export function periodStart(period: SourcePeriod, now: number): number | null {
  const b = pulseBounds(now)
  if (period === 'today') return b.todayStart
  if (period === '7d') return b.todayStart - 6 * DAY
  if (period === 'month') return b.monthStart
  if (period === '30d') return b.todayStart - 29 * DAY
  return null
}

const NOT_RECORDED = 'Not recorded'
const FORM_LABELS: Record<string, string> = {
  apply: 'Offer page', quiz: 'Career quiz', curriculum_request: 'Curriculum request',
  contact: 'Contact form', employer: 'Employer enquiry', other: 'Other',
}

const COLS = ['came_from', 'came_from_campaign', 'came_from_ad', 'first_link', 'first_referrer', 'first_visit_at', 'latest_from', 'latest_campaign', 'latest_ad', 'latest_link', 'latest_visit_at'] as const

/** The first of the given tables (aliases) that has a recorded source, column by column. */
function pick(aliases: string[]): string {
  return COLS.map((col) => {
    const whens = aliases.map((a) => `WHEN ${a}.came_from IS NOT NULL THEN ${a}.${col}`).join(' ')
    return `CASE ${whens} END AS ${col}`
  }).join(',\n')
}

const iso = (value: unknown): string | null => {
  if (!value) return null
  const d = value instanceof Date ? value : new Date(String(value))
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}
const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)
const visibleEmail = (value: unknown): string | null => {
  const email = str(value)
  return email && !email.endsWith('.invalid') ? email : null
}

function toRow(kind: SourceRow['kind'], r: Row, extra: { name: string; detail: string | null; amount?: number | null }): SourceRow {
  let from = str(r.came_from)
  let campaign = str(r.came_from_campaign)
  let ad = str(r.came_from_ad)
  let firstLink = str(r.first_link)
  let referrer = str(r.first_referrer)
  // An applicant from before this release that the migration couldn't describe.
  if (!from && kind === 'applicant') {
    const legacy = legacyLeadCameFrom({ utm: { source: str(r.utm_source), medium: str(r.utm_medium), campaign: str(r.utm_campaign), content: str(r.utm_content) }, referrer: str(r.referrer), landingPath: str(r.landing_path) })
    from = legacy.cameFrom ?? null
    campaign = legacy.cameFromCampaign ?? null
    ad = legacy.cameFromAd ?? null
    firstLink = legacy.firstLink ?? null
    referrer = legacy.firstReferrer ?? null
  }
  return {
    kind,
    at: iso(r.at) ?? '',
    name: extra.name || 'Someone',
    email: visibleEmail(r.email),
    detail: extra.detail,
    amount: extra.amount ?? null,
    from: from ?? NOT_RECORDED,
    campaign,
    ad,
    firstLink,
    referrer,
    firstVisitAt: iso(r.first_visit_at),
    latestFrom: str(r.latest_from),
    latestCampaign: str(r.latest_campaign),
    latestAd: str(r.latest_ad),
    latestLink: str(r.latest_link),
    latestVisitAt: iso(r.latest_visit_at),
  }
}

const fullName = (r: Row) => [str(r.first_name), str(r.last_name)].filter(Boolean).join(' ')

export async function getSources(payload: Payload, opts: { period: SourcePeriod; kind: SourceKind; now?: number }): Promise<SourcesResult> {
  const now = opts.now ?? Date.now()
  const start = periodStart(opts.period, now)
  const since = start === null ? null : new Date(start).toISOString()
  const sinceSql = since ?? '1970-01-01T00:00:00.000Z'
  const want = (kind: SourceRow['kind']) => opts.kind === 'all' || opts.kind === kind
  const limit = ROW_LIMIT + 1

  const [leads, users, enrolments] = await Promise.all([
    want('applicant')
      ? query(payload, sql`
        SELECT l.created_at AS at, l.first_name, l.email, l.source::text AS form, c.title AS programme,
          l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content, l.referrer, l.landing_path,
          ${sql.raw(pick(['l']))}
        FROM leads l LEFT JOIN courses c ON c.id = l.course_id
        WHERE l.created_at >= ${sinceSql}::timestamptz
        ORDER BY l.created_at DESC LIMIT ${limit}`)
      : Promise.resolve([] as Row[]),
    want('account')
      ? query(payload, sql`
        SELECT u.created_at AS at, u.first_name, u.last_name, u.email, ${sql.raw(pick(['u', 'l']))}
        FROM users u
        LEFT JOIN LATERAL (
          SELECT * FROM leads l WHERE (l.user_id = u.id OR lower(l.email) = lower(u.email)) AND l.came_from IS NOT NULL
          ORDER BY l.created_at LIMIT 1
        ) l ON true
        WHERE u.role = 'student' AND u.created_at >= ${sinceSql}::timestamptz
        ORDER BY u.created_at DESC LIMIT ${limit}`)
      : Promise.resolve([] as Row[]),
    want('enrolment')
      ? query(payload, sql`
        SELECT e.enrolled_at AS at, u.first_name, u.last_name, u.email, c.title AS programme,
          e.order_id, o.amount, ${sql.raw(pick(['e', 'o', 'u', 'l']))}
        FROM enrollments e
        LEFT JOIN users u ON u.id = e.student_id
        LEFT JOIN courses c ON c.id = e.course_id
        LEFT JOIN orders o ON o.reference = e.order_id
        LEFT JOIN LATERAL (
          SELECT * FROM leads l WHERE (l.user_id = u.id OR lower(l.email) = lower(u.email)) AND l.came_from IS NOT NULL
          ORDER BY l.created_at LIMIT 1
        ) l ON true
        WHERE e.enrolled_at >= ${sinceSql}::timestamptz
        ORDER BY e.enrolled_at DESC LIMIT ${limit}`)
      : Promise.resolve([] as Row[]),
  ])

  const rows: SourceRow[] = [
    ...leads.map((r) => toRow('applicant', r, {
      name: str(r.first_name) ?? '',
      detail: [FORM_LABELS[String(r.form)] ?? str(r.form), str(r.programme)].filter(Boolean).join(' · ') || null,
    })),
    ...users.map((r) => toRow('account', r, { name: fullName(r), detail: null })),
    ...enrolments.map((r) => toRow('enrolment', r, {
      name: fullName(r),
      detail: str(r.programme),
      amount: r.amount === null || r.amount === undefined ? null : Number(r.amount),
    })),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))

  const truncated = leads.length > ROW_LIMIT || users.length > ROW_LIMIT || enrolments.length > ROW_LIMIT || rows.length > ROW_LIMIT

  // Totals use every row fetched (each kind is capped separately), so they match the list.
  const totals = new Map<string, SourceTotal>()
  const campaigns = new Map<string, CampaignTotal>()
  for (const row of rows) {
    const t = totals.get(row.from) ?? { from: row.from, applicant: 0, account: 0, enrolment: 0 }
    t[row.kind] += 1
    totals.set(row.from, t)
    if (row.campaign || row.ad) {
      const key = `${row.from}\u0000${row.campaign ?? ''}\u0000${row.ad ?? ''}`
      const c = campaigns.get(key) ?? { from: row.from, campaign: row.campaign ?? '(no campaign)', ad: row.ad, applicant: 0, account: 0, enrolment: 0 }
      c[row.kind] += 1
      campaigns.set(key, c)
    }
  }
  const byWeight = <T extends { applicant: number; account: number; enrolment: number }>(a: T, b: T) =>
    b.enrolment - a.enrolment || b.applicant - a.applicant || b.account - a.account

  return {
    period: opts.period,
    since,
    totals: [...totals.values()].sort(byWeight),
    campaigns: [...campaigns.values()].sort(byWeight).slice(0, 50),
    rows: rows.slice(0, ROW_LIMIT),
    truncated,
  }
}
