/**
 * Pulse: the owner's live numbers app (/pulse). Records enrolments, renewals and registrations
 * as they happen, answers the dashboard's summary, and sends a push notification for every
 * enrolment. See docs/PULSE.md.
 *
 * Recording never throws: a Pulse failure is logged and must never affect a payment, a signup or
 * an email.
 */
import type { Payload } from 'payload'
import { sql } from '@payloadcms/db-postgres'
import webpush from 'web-push'
import { logger } from './logger.js'
import type { LifecycleEvent } from './lifecycle/events.js'
import {
  ALERT_KINDS,
  PULSE_KINDS,
  PULSE_MIGRATIONS,
  SOURCES,
  STALE_PUSH_STATUSES,
  accountKey,
  applicantKey,
  asSource,
  chartDays,
  dayKeyOf,
  dayStartOf,
  daysEnding,
  enrolmentKey,
  noticeText,
  pulseBounds,
  renewalKey,
  type FunnelStage,
  type PulseKind,
  type PulseSource,
} from './pulse-core.js'

type Row = Record<string, unknown>
type SQLQuery = ReturnType<typeof sql>

async function query<T extends Row = Row>(payload: Payload, statement: SQLQuery): Promise<T[]> {
  const db = payload.db as unknown as { drizzle: { execute: (q: SQLQuery) => Promise<{ rows: T[] }> } }
  const result = await db.drizzle.execute(statement)
  return result.rows
}

/** Postgres error code (node-postgres puts it on the error or its cause). */
export function pgCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null
  const code = e?.code ?? e?.cause?.code
  return typeof code === 'string' ? code : undefined
}
const UNDEFINED_COLUMN = '42703'
const UNDEFINED_TABLE = '42P01'

const iso = (ms: number) => new Date(ms).toISOString()
const num = (value: unknown) => Number(value ?? 0) || 0

/* ------------------------------------------------------------------------ */
/* Recording                                                                */
/* ------------------------------------------------------------------------ */

export interface PulseRecord {
  key: string
  kind: PulseKind
  occurredAt?: string | Date | null
  amount?: number | null
  courseTitle?: string | null
  firstName?: string | null
  source?: string | null
}

/** Inserts the event once (by key). Returns true when it is new. Never throws. */
export async function recordPulse(payload: Payload, event: PulseRecord): Promise<boolean> {
  try {
    const at = event.occurredAt ? new Date(event.occurredAt) : new Date()
    const occurredAt = Number.isNaN(at.getTime()) ? new Date() : at
    const insert = (withSource: boolean) =>
      query<{ id: number }>(
        payload,
        withSource
          ? sql`
            INSERT INTO pulse_events (key, kind, occurred_at, amount, course_title, first_name, source)
            VALUES (${event.key}, ${event.kind}, ${occurredAt.toISOString()}::timestamptz, ${event.amount ?? null},
                    ${event.courseTitle ?? null}, ${event.firstName ?? null}, ${event.source ?? null})
            ON CONFLICT (key) DO NOTHING
            RETURNING id`
          : sql`
            INSERT INTO pulse_events (key, kind, occurred_at, amount, course_title, first_name)
            VALUES (${event.key}, ${event.kind}, ${occurredAt.toISOString()}::timestamptz, ${event.amount ?? null},
                    ${event.courseTitle ?? null}, ${event.firstName ?? null})
            ON CONFLICT (key) DO NOTHING
            RETURNING id`,
      )
    // Until the funnel migration runs there is no `source` column: still record (and alert).
    const rows = await insert(true).catch((err: unknown) => {
      if (pgCode(err) !== UNDEFINED_COLUMN) throw err
      logger.warn({ key: event.key }, 'pulse_source_column_missing_run_migrate')
      return insert(false)
    })
    const inserted = rows.length > 0
    if (inserted && ALERT_KINDS.includes(event.kind)) {
      void sendPulsePush(payload, event).catch((err: unknown) => logger.warn({ err }, 'pulse_push_failed'))
    }
    return inserted
  } catch (err) {
    logger.error({ err, key: event.key, kind: event.kind }, 'pulse_record_failed')
    return false
  }
}

async function courseTitle(payload: Payload, course: unknown): Promise<string | null> {
  const id = typeof course === 'object' && course !== null ? (course as { id?: unknown }).id : course
  if (id === undefined || id === null || id === '' || !Number.isFinite(Number(id))) return null
  try {
    const [row] = await query<{ title: string } & Row>(payload, sql`SELECT title FROM courses WHERE id = ${Number(id)}`)
    return row?.title ?? null
  } catch {
    return null
  }
}

/** Someone gave their details (a new applicant, from any form). Once per applicant. */
export async function recordApplicant(
  payload: Payload,
  lead: { id: number | string; firstName?: string | null; source?: string | null; course?: unknown; createdAt?: string | null },
): Promise<void> {
  await recordPulse(payload, {
    key: applicantKey(lead.id),
    kind: 'applicant',
    occurredAt: lead.createdAt ?? null,
    firstName: lead.firstName ?? null,
    source: asSource(lead.source ?? 'apply'),
    courseTitle: await courseTitle(payload, lead.course),
  })
}

/** A learner created their SkillsAir account. Staff accounts don't count. */
export async function recordAccount(
  payload: Payload,
  user: { id: number | string; firstName?: string | null; role?: string | null; createdAt?: string | null },
): Promise<void> {
  if (user.role && user.role !== 'student') return
  await recordPulse(payload, { key: accountKey(user.id), kind: 'account', occurredAt: user.createdAt ?? null, firstName: user.firstName ?? null })
}

interface OrderFacts {
  reference: string
  amount: number | null
  occurred_at: string | null
  course_title: string | null
  first_name: string | null
}

const ORDER_FACTS = sql`
  SELECT o.reference, o.amount::float AS amount, coalesce(o.paid_at, o.created_at) AS occurred_at,
         c.title AS course_title, u.first_name
  FROM orders o LEFT JOIN courses c ON c.id = o.course_id LEFT JOIN users u ON u.id = o.user_id`

/** Enrolments and renewals, from the lifecycle events billing already raises. Never throws. */
export async function recordPulseForLifecycle(payload: Payload, event: LifecycleEvent): Promise<void> {
  try {
    if (event.type === 'first_payment_success') {
      const [order] = await query<OrderFacts & Row>(payload, sql`${ORDER_FACTS} WHERE o.id = ${event.orderId}`)
      if (!order) return
      await recordPulse(payload, {
        key: enrolmentKey(order.reference), kind: 'enrolment', occurredAt: order.occurred_at,
        amount: order.amount, courseTitle: order.course_title, firstName: order.first_name,
      })
    } else if (event.type === 'resubscribed') {
      const [order] = await query<OrderFacts & Row>(
        payload,
        sql`${ORDER_FACTS} WHERE o.reference = (SELECT initial_order_reference FROM subscriptions WHERE id = ${event.subscriptionId})`,
      )
      if (!order) return
      await recordPulse(payload, {
        key: enrolmentKey(order.reference), kind: 'enrolment', occurredAt: order.occurred_at,
        amount: order.amount, courseTitle: order.course_title, firstName: order.first_name,
      })
    } else if (event.type === 'renewal_success') {
      const [sub] = await query<{ course_title: string | null; first_name: string | null } & Row>(
        payload,
        sql`SELECT c.title AS course_title, u.first_name FROM subscriptions s
            LEFT JOIN courses c ON c.id = s.course_id LEFT JOIN users u ON u.id = s.user_id
            WHERE s.id = ${event.subscriptionId}`,
      )
      // Card renewals carry Paystack's transaction reference; without one, one renewal per
      // subscription per Lagos day.
      const fallback = `sub:${event.subscriptionId}:${new Date(Date.now() + 3_600_000).toISOString().slice(0, 10)}`
      await recordPulse(payload, {
        key: renewalKey(event.reference ?? fallback), kind: 'renewal',
        amount: event.amount ?? null, courseTitle: sub?.course_title ?? null, firstName: sub?.first_name ?? null,
      })
    }
  } catch (err) {
    logger.error({ err, type: event.type }, 'pulse_lifecycle_failed')
  }
}

/* ------------------------------------------------------------------------ */
/* Summary                                                                  */
/* ------------------------------------------------------------------------ */

export interface PulseCounts {
  today: number
  yesterday: number
  yesterdaySoFar: number
  month: number
  previousMonth: number
  previousMonthSoFar: number
  total: number
  /** Per Lagos day, oldest first; the last value is today. */
  daily: number[]
}

export interface PulseFeedItem {
  id: number
  kind: PulseKind
  at: string
  amount: number | null
  courseTitle: string | null
  firstName: string | null
  source: PulseSource | null
}

export interface FunnelRow {
  source: PulseSource
  /** Gave their details and went no further (for the offer page and quiz: saw the offer, went back). */
  details: number
  /** Created an account, stopped at payment. */
  account: number
  paid: number
}
export type FunnelPeriod = 'today' | 'month' | 'total'

export interface PulseSummary {
  asOf: string
  days: string[]
  counts: Record<PulseKind, PulseCounts>
  revenue: { today: number; month: number }
  /** Everyone who came in during each period, by where they came from and where they are now. */
  funnel: Record<FunnelPeriod, FunnelRow[]>
  recent: PulseFeedItem[]
  lastId: number
}

/**
 * Everyone who came in (an applicant, or an account made without applying) with the time they
 * arrived and where they are now: details, account or paid. Shared by every funnel view.
 */
const STAGED_PEOPLE = sql`
    WITH people AS (
      SELECT l.source::text AS source, l.created_at AS arrived_at, coalesce(l.user_id, u.id) AS user_id,
             (l.status::text = 'paid') AS lead_paid
      FROM leads l
      LEFT JOIN users u ON l.user_id IS NULL AND l.email IS NOT NULL AND lower(u.email) = lower(l.email) AND u.role = 'student'
      UNION ALL
      SELECT 'direct', u.created_at, u.id, false
      FROM users u
      WHERE u.role = 'student'
        AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM leads l WHERE lower(l.email) = lower(u.email))
    ),
    paid AS (SELECT DISTINCT user_id FROM orders WHERE status = 'success' AND type IN ('subscription', 'course')),
    staged AS (
      SELECT p.source, p.arrived_at,
        CASE WHEN p.lead_paid OR pd.user_id IS NOT NULL THEN 'paid' WHEN p.user_id IS NOT NULL THEN 'account' ELSE 'details' END AS stage
      FROM people p LEFT JOIN paid pd ON pd.user_id = p.user_id
    )`

function funnelRows(rows: Row[], column: string): FunnelRow[] {
  return SOURCES.map((source) => {
    const row: FunnelRow = { source, details: 0, account: 0, paid: 0 }
    for (const r of rows) {
      if (asSource(r.source) !== source) continue
      row[r.stage as FunnelStage] += num(r[column])
    }
    return row
  }).filter((row) => row.details + row.account + row.paid > 0)
}

let funnelCache: { key: string; at: number; value: Record<FunnelPeriod, FunnelRow[]> } | null = null
const FUNNEL_TTL_MS = 15_000
/** For tests. */
export function clearFunnelCache(): void { funnelCache = null }

/**
 * Where people stopped. A person is an applicant (leads, any form), or a learner account with no
 * applicant record ("signed up directly"); they arrived when that record was created. Their stage
 * now: paid (the applicant is marked paid, or their account has a successful subscription or
 * programme payment), account (an account but no payment), or details (neither).
 */
export async function getFunnel(payload: Payload, now = Date.now()): Promise<Record<FunnelPeriod, FunnelRow[]>> {
  const b = pulseBounds(now)
  const key = `${b.todayStart}`
  if (funnelCache && funnelCache.key === key && now - funnelCache.at < FUNNEL_TTL_MS) return funnelCache.value
  const rows = await query<Row>(
    payload,
    sql`
    ${STAGED_PEOPLE}
    SELECT source, stage,
      count(*) FILTER (WHERE arrived_at >= ${iso(b.todayStart)}::timestamptz)::int AS today,
      count(*) FILTER (WHERE arrived_at >= ${iso(b.monthStart)}::timestamptz)::int AS month,
      count(*)::int AS total
    FROM staged GROUP BY 1, 2`,
  )
  const value = {} as Record<FunnelPeriod, FunnelRow[]>
  for (const period of ['today', 'month', 'total'] as const) value[period] = funnelRows(rows, period)
  funnelCache = { key, at: now, value }
  return value
}

export async function getPulseSummary(payload: Payload, now = Date.now()): Promise<PulseSummary> {
  const b = pulseBounds(now)
  const days = chartDays(now)
  const between = (from: number, to: number) =>
    sql`count(*) FILTER (WHERE occurred_at >= ${iso(from)}::timestamptz AND occurred_at < ${iso(to)}::timestamptz)::int`
  const kinds = sql.raw(PULSE_KINDS.map((k) => `'${k}'`).join(', '))
  const [counts, daily, revenue, recent, funnel] = await Promise.all([
    query<Row>(
      payload,
      sql`SELECT kind,
        ${between(b.todayStart, b.now + 1)} AS today,
        ${between(b.yesterdayStart, b.todayStart)} AS yesterday,
        ${between(b.yesterdayStart, b.yesterdaySameTime + 1)} AS yesterday_so_far,
        ${between(b.monthStart, b.now + 1)} AS month,
        ${between(b.previousMonthStart, b.monthStart)} AS previous_month,
        ${between(b.previousMonthStart, b.previousMonthSameTime + 1)} AS previous_month_so_far,
        count(*)::int AS total
      FROM pulse_events WHERE kind IN (${kinds}) GROUP BY kind`,
    ),
    query<Row>(
      payload,
      sql`SELECT kind, to_char((occurred_at AT TIME ZONE 'UTC') + interval '1 hour', 'YYYY-MM-DD') AS day, count(*)::int AS n
      FROM pulse_events WHERE kind IN (${kinds}) AND occurred_at >= ${iso(b.chartStart)}::timestamptz GROUP BY 1, 2`,
    ),
    query<Row>(
      payload,
      sql`SELECT
        coalesce(sum(amount) FILTER (WHERE occurred_at >= ${iso(b.todayStart)}::timestamptz), 0)::float AS today,
        coalesce(sum(amount), 0)::float AS month
      FROM pulse_events WHERE kind IN ('enrolment', 'renewal') AND occurred_at >= ${iso(b.monthStart)}::timestamptz`,
    ),
    query<Row>(
      payload,
      sql`SELECT id, kind, occurred_at, amount::float AS amount, course_title, first_name, source
      FROM pulse_events WHERE kind IN (${kinds}) ORDER BY occurred_at DESC, id DESC LIMIT 30`,
    ).catch((err: unknown) => {
      if (pgCode(err) !== UNDEFINED_COLUMN) throw err
      return query<Row>(
        payload,
        sql`SELECT id, kind, occurred_at, amount::float AS amount, course_title, first_name, NULL AS source
        FROM pulse_events WHERE kind IN (${kinds}) ORDER BY occurred_at DESC, id DESC LIMIT 30`,
      )
    }),
    getFunnel(payload, now),
  ])

  const result = {} as Record<PulseKind, PulseCounts>
  for (const kind of PULSE_KINDS) {
    const row = counts.find((r) => r.kind === kind) ?? {}
    const byDay = new Map(daily.filter((r) => r.kind === kind).map((r) => [String(r.day), num(r.n)]))
    result[kind] = {
      today: num(row.today),
      yesterday: num(row.yesterday),
      yesterdaySoFar: num(row.yesterday_so_far),
      month: num(row.month),
      previousMonth: num(row.previous_month),
      previousMonthSoFar: num(row.previous_month_so_far),
      total: num(row.total),
      daily: days.map((day) => byDay.get(day) ?? 0),
    }
  }
  const [lastRow] = await query<{ id: number }>(payload, sql`SELECT coalesce(max(id), 0)::int AS id FROM pulse_events WHERE kind IN (${kinds})`)
  return {
    asOf: iso(now),
    days,
    counts: result,
    revenue: { today: num(revenue[0]?.today), month: num(revenue[0]?.month) },
    funnel,
    recent: recent.map((r) => ({
      id: num(r.id),
      kind: r.kind as PulseKind,
      at: new Date(String(r.occurred_at)).toISOString(),
      amount: r.amount === null ? null : num(r.amount),
      courseTitle: (r.course_title as string | null) ?? null,
      firstName: (r.first_name as string | null) ?? null,
      source: r.source ? asSource(r.source) : null,
    })),
    lastId: num(lastRow?.id),
  }
}

/* ------------------------------------------------------------------------ */
/* One day: Yesterday, or any date the owner picks                          */
/* ------------------------------------------------------------------------ */

export interface PulseDay {
  date: string
  previousDate: string
  /** For each number: that day, and the whole day before. */
  counts: Record<PulseKind, { day: number; previousDay: number; daily: number[] }>
  /** The 14 days ending with this one (sparkline). */
  days: string[]
  revenue: number
  /** Everyone who came in that day, by where they came from and where they are now. */
  funnel: FunnelRow[]
  /** That day's events, newest first (up to 100). */
  events: PulseFeedItem[]
  moreEvents: boolean
}

const dayCache = new Map<string, { at: number; value: PulseDay }>()
const DAY_TTL_MS = 30_000

/** Everything Pulse shows, for one Lagos day. Returns null for a date that isn't a real past day. */
export async function getPulseDay(payload: Payload, date: string, now = Date.now()): Promise<PulseDay | null> {
  const from = dayStartOf(date, now)
  if (from === null) return null
  const hit = dayCache.get(date)
  if (hit && now - hit.at < DAY_TTL_MS) return hit.value
  const DAY = 24 * 3600 * 1000
  const to = from + DAY
  const prev = from - DAY
  const days = daysEnding(from)
  const chartFrom = from - 13 * DAY
  const kinds = sql.raw(PULSE_KINDS.map((k) => `'${k}'`).join(', '))
  const eventsQuery = (withSource: boolean) =>
    query<Row>(
      payload,
      sql`SELECT id, kind, occurred_at, amount::float AS amount, course_title, first_name, ${withSource ? sql`source` : sql`NULL AS source`}
      FROM pulse_events WHERE kind IN (${kinds}) AND occurred_at >= ${iso(from)}::timestamptz AND occurred_at < ${iso(to)}::timestamptz
      ORDER BY occurred_at DESC, id DESC LIMIT 101`,
    )
  const [series, revenue, funnel, events] = await Promise.all([
    query<Row>(
      payload,
      sql`SELECT kind, to_char((occurred_at AT TIME ZONE 'UTC') + interval '1 hour', 'YYYY-MM-DD') AS day, count(*)::int AS n
      FROM pulse_events WHERE kind IN (${kinds}) AND occurred_at >= ${iso(chartFrom)}::timestamptz AND occurred_at < ${iso(to)}::timestamptz
      GROUP BY 1, 2`,
    ),
    query<Row>(
      payload,
      sql`SELECT coalesce(sum(amount), 0)::float AS total FROM pulse_events
      WHERE kind IN ('enrolment', 'renewal') AND occurred_at >= ${iso(from)}::timestamptz AND occurred_at < ${iso(to)}::timestamptz`,
    ),
    query<Row>(
      payload,
      sql`${STAGED_PEOPLE}
      SELECT source, stage, count(*)::int AS n FROM staged
      WHERE arrived_at >= ${iso(from)}::timestamptz AND arrived_at < ${iso(to)}::timestamptz GROUP BY 1, 2`,
    ),
    eventsQuery(true).catch((err: unknown) => {
      if (pgCode(err) !== UNDEFINED_COLUMN) throw err
      return eventsQuery(false)
    }),
  ])
  const previousDate = dayKeyOf(prev)
  const counts = {} as PulseDay['counts']
  for (const kind of PULSE_KINDS) {
    const byDay = new Map(series.filter((r) => r.kind === kind).map((r) => [String(r.day), num(r.n)]))
    const daily = days.map((d) => byDay.get(d) ?? 0)
    counts[kind] = { day: daily[13] ?? 0, previousDay: daily[12] ?? 0, daily }
  }
  const value: PulseDay = {
    date,
    previousDate,
    counts,
    days,
    revenue: num(revenue[0]?.total),
    funnel: funnelRows(funnel, 'n'),
    events: events.slice(0, 100).map((r) => ({
      id: num(r.id),
      kind: r.kind as PulseKind,
      at: new Date(String(r.occurred_at)).toISOString(),
      amount: r.amount === null ? null : num(r.amount),
      courseTitle: (r.course_title as string | null) ?? null,
      firstName: (r.first_name as string | null) ?? null,
      source: r.source ? asSource(r.source) : null,
    })),
    moreEvents: events.length > 100,
  }
  if (dayCache.size > 60) dayCache.clear()
  dayCache.set(date, { at: now, value })
  return value
}

/** For tests. */
export function clearDayCache(): void { dayCache.clear() }

/* ------------------------------------------------------------------------ */
/* Push notifications                                                       */
/* ------------------------------------------------------------------------ */

export function vapidPublicKey(): string | null {
  return process.env.PULSE_VAPID_PUBLIC_KEY?.trim() || null
}

function configurePush(): boolean {
  const publicKey = vapidPublicKey()
  const privateKey = process.env.PULSE_VAPID_PRIVATE_KEY?.trim()
  if (!publicKey || !privateKey) return false
  webpush.setVapidDetails(process.env.PULSE_VAPID_SUBJECT?.trim() || 'mailto:hello@skillsair.com', publicKey, privateKey)
  return true
}

export interface PushDevice {
  endpoint: string
  keys: { p256dh: string; auth: string }
  label?: string | null
}

export async function saveDevice(payload: Payload, userId: number, device: PushDevice): Promise<void> {
  await query(
    payload,
    sql`INSERT INTO pulse_devices (user_id, endpoint, p256dh, auth, label)
        VALUES (${userId}, ${device.endpoint}, ${device.keys.p256dh}, ${device.keys.auth}, ${device.label ?? null})
        ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh,
          auth = EXCLUDED.auth, label = EXCLUDED.label`,
  )
}

export async function removeDevice(payload: Payload, userId: number, endpoint: string): Promise<void> {
  await query(payload, sql`DELETE FROM pulse_devices WHERE endpoint = ${endpoint} AND user_id = ${userId}`)
}

export interface PushResult {
  sent: number
  failed: number
  configured: boolean
  /** Phones removed because their registration no longer works; they re-register when Pulse opens. */
  removed: number
  errors: Array<{ status: number | null; message: string }>
}

async function noteDeviceError(payload: Payload, deviceId: number, message: string | null): Promise<void> {
  // last_error columns arrive with 20261223_090000_pulse_device_status; ignore until then.
  await query(payload, sql`UPDATE pulse_devices SET last_error = ${message}, last_error_at = ${message ? sql`now()` : sql`NULL`} WHERE id = ${deviceId}`).catch(() => undefined)
}

/**
 * Sends one notification to every registered device (all are admins'), or only to one user's
 * devices for a test. A device the push service no longer accepts (gone, or registered with other
 * keys: 401/403/404/410) is removed, and the phone registers again the next time Pulse opens.
 */
export async function sendPulsePush(
  payload: Payload,
  event: { key?: string; kind: PulseKind; amount?: number | null; courseTitle?: string | null; firstName?: string | null },
  onlyUserId?: number,
): Promise<PushResult> {
  if (!configurePush()) {
    logger.warn('pulse_push_not_configured')
    return { sent: 0, failed: 0, configured: false, removed: 0, errors: [] }
  }
  const devices = await query<{ id: number; endpoint: string; p256dh: string; auth: string } & Row>(
    payload,
    onlyUserId === undefined
      ? sql`SELECT d.id, d.endpoint, d.p256dh, d.auth FROM pulse_devices d JOIN users u ON u.id = d.user_id WHERE u.role = 'admin' AND u.is_active = true`
      : sql`SELECT id, endpoint, p256dh, auth FROM pulse_devices WHERE user_id = ${onlyUserId}`,
  )
  const { title, body } = noticeText(event)
  const tag = event.key ?? `${event.kind}-${Date.now()}`
  const message = JSON.stringify({ title, body, kind: event.kind, tag, url: '/pulse/' })
  let sent = 0
  let failed = 0
  let removed = 0
  const errors: PushResult['errors'] = []
  await Promise.all(
    devices.map(async (device) => {
      try {
        await webpush.sendNotification({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, message, { TTL: 6 * 3600, urgency: 'high' })
        sent += 1
        await query(payload, sql`UPDATE pulse_devices SET last_sent_at = now() WHERE id = ${device.id}`)
        await noteDeviceError(payload, device.id, null)
      } catch (err) {
        failed += 1
        const status = (err as { statusCode?: number }).statusCode ?? null
        const message = String((err as { body?: unknown }).body || (err as Error).message || 'unknown error').slice(0, 300)
        errors.push({ status, message })
        if (status !== null && STALE_PUSH_STATUSES.includes(status)) {
          removed += 1
          logger.warn({ status, deviceId: device.id }, 'pulse_push_device_stale_removed')
          await query(payload, sql`DELETE FROM pulse_devices WHERE id = ${device.id}`)
        } else {
          logger.warn({ err, status, deviceId: device.id }, 'pulse_push_device_failed')
          await noteDeviceError(payload, device.id, status ? `${status}: ${message}` : message)
        }
      }
    }),
  )
  if (!devices.length) logger.warn({ kind: event.kind }, 'pulse_push_no_devices')
  return { sent, failed, configured: true, removed, errors }
}

/* ------------------------------------------------------------------------ */
/* Alert check                                                              */
/* ------------------------------------------------------------------------ */

export interface PulseHealth {
  keys: boolean
  database: { ready: boolean; missing: string[] }
  thisDevice: { registered: boolean; lastSentAt: string | null; lastError: string | null; lastErrorAt: string | null } | null
  yourDevices: number
  lastAlertEvent: { kind: PulseKind; at: string } | null
}

/** Everything the phone needs to say why alerts would or wouldn't arrive. Never throws on a missing table. */
export async function getPulseHealth(payload: Payload, userId: number, endpoint?: string | null): Promise<PulseHealth> {
  const applied = await query<{ name: string } & Row>(payload, sql`SELECT name FROM payload_migrations`).catch(() => [] as Array<{ name: string } & Row>)
  const names = new Set(applied.map((r) => r.name))
  const missing = PULSE_MIGRATIONS.filter((name) => !names.has(name))
  let thisDevice: PulseHealth['thisDevice'] = null
  let yourDevices = 0
  let lastAlertEvent: PulseHealth['lastAlertEvent'] = null
  try {
    const [count] = await query<{ n: number } & Row>(payload, sql`SELECT count(*)::int AS n FROM pulse_devices WHERE user_id = ${userId}`)
    yourDevices = num(count?.n)
    if (endpoint) {
      const [row] = await query<Row>(payload, sql`SELECT * FROM pulse_devices WHERE endpoint = ${endpoint} AND user_id = ${userId}`)
      thisDevice = {
        registered: Boolean(row),
        lastSentAt: row?.last_sent_at ? new Date(String(row.last_sent_at)).toISOString() : null,
        lastError: (row?.last_error as string | null | undefined) ?? null,
        lastErrorAt: row?.last_error_at ? new Date(String(row.last_error_at)).toISOString() : null,
      }
    }
    const [last] = await query<Row>(payload, sql`SELECT kind, occurred_at FROM pulse_events WHERE kind IN ('enrolment', 'renewal') ORDER BY occurred_at DESC LIMIT 1`)
    if (last) lastAlertEvent = { kind: last.kind as PulseKind, at: new Date(String(last.occurred_at)).toISOString() }
  } catch (err) {
    if (pgCode(err) !== UNDEFINED_TABLE) throw err
  }
  return { keys: Boolean(vapidPublicKey() && process.env.PULSE_VAPID_PRIVATE_KEY?.trim()), database: { ready: missing.length === 0, missing }, thisDevice, yourDevices, lastAlertEvent }
}
