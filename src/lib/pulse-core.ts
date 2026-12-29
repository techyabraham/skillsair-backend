/**
 * Pulse (the owner's live numbers app): pure helpers, no database. See docs/PULSE.md.
 */
import { createHash } from 'node:crypto'

/**
 * The live numbers. 'registration' (one per email, the first release) is no longer recorded or
 * shown: applicants and accounts replace it. Its old rows stay in the table, unused.
 */
export type PulseKind = 'enrolment' | 'renewal' | 'applicant' | 'account'
export const PULSE_KINDS: readonly PulseKind[] = ['enrolment', 'renewal', 'applicant', 'account']

/** Events that send a phone notification and an in-app pop-up: paid enrolments and renewals. */
export const ALERT_KINDS: readonly PulseKind[] = ['enrolment', 'renewal']

/** Pulse's migrations, in order: the alert check reports any that haven't run. */
export const PULSE_MIGRATIONS = ['20261217_090000_pulse', '20261221_090000_pulse_funnel', '20261223_090000_pulse_device_status'] as const

/** Push-service answers that mean this phone's registration no longer works (gone, or made with other keys). */
export const STALE_PUSH_STATUSES: readonly number[] = [401, 403, 404, 410]

/** Where an applicant came from (leads.source), plus people who made an account without applying. */
export const SOURCES = ['apply', 'quiz', 'curriculum_request', 'contact', 'employer', 'other', 'direct'] as const
export type PulseSource = (typeof SOURCES)[number]
export const SOURCE_LABELS: Record<PulseSource, string> = {
  apply: 'Offer page',
  quiz: 'Career quiz',
  curriculum_request: 'Curriculum request',
  contact: 'Contact form',
  employer: 'Employer enquiry',
  other: 'Other',
  direct: 'Signed up directly',
}
export const asSource = (value: unknown): PulseSource =>
  (SOURCES as readonly string[]).includes(String(value)) ? (value as PulseSource) : 'other'

/** Where a person is now: gave details only, made an account but hasn't paid, or paid. */
export type FunnelStage = 'details' | 'account' | 'paid'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
/** Lagos is UTC+1 all year (no daylight saving). */
const LAGOS_OFFSET = HOUR

/** First release: one registration per email address, hashed. Kept for the backfill check. */
export function registrationKey(email: string): string {
  return `reg:${createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex')}`
}

export const enrolmentKey = (orderReference: string): string => `enrol:${orderReference}`
export const renewalKey = (reference: string): string => `renewal:${reference}`
export const applicantKey = (leadId: number | string): string => `applicant:${leadId}`
export const accountKey = (userId: number | string): string => `account:${userId}`

export interface PulseBounds {
  now: number
  todayStart: number
  yesterdayStart: number
  /** The same moment yesterday, so "today so far" compares like with like. */
  yesterdaySameTime: number
  monthStart: number
  previousMonthStart: number
  /** The same point in the previous month (clamped to its length). */
  previousMonthSameTime: number
  /** Start of the first of the 14 Lagos days in the chart (today is the last). */
  chartStart: number
}

/** Lagos-day and Lagos-month boundaries for `now`, as UTC epoch milliseconds. */
export function pulseBounds(now: number): PulseBounds {
  const local = new Date(now + LAGOS_OFFSET)
  const y = local.getUTCFullYear()
  const m = local.getUTCMonth()
  const todayStart = Date.UTC(y, m, local.getUTCDate()) - LAGOS_OFFSET
  const monthStart = Date.UTC(y, m, 1) - LAGOS_OFFSET
  const previousMonthStart = Date.UTC(y, m - 1, 1) - LAGOS_OFFSET
  const previousMonthSameTime = Math.min(previousMonthStart + (now - monthStart), monthStart)
  return {
    now,
    todayStart,
    yesterdayStart: todayStart - DAY,
    yesterdaySameTime: now - DAY,
    monthStart,
    previousMonthStart,
    previousMonthSameTime,
    chartStart: todayStart - 13 * DAY,
  }
}

/** The 14 Lagos day keys (YYYY-MM-DD) ending today. */
export function chartDays(now: number): string[] {
  const { chartStart } = pulseBounds(now)
  return Array.from({ length: 14 }, (_, i) => new Date(chartStart + i * DAY + LAGOS_OFFSET).toISOString().slice(0, 10))
}

export function formatNaira(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return ''
  return `₦${Math.round(amount).toLocaleString('en-NG')}`
}

export interface PulseNotice {
  kind: PulseKind
  amount?: number | null
  courseTitle?: string | null
  firstName?: string | null
}

/** Push notification text. First name only: the owner's lock screen is not the place for emails. */
export function noticeText(event: PulseNotice): { title: string; body: string } {
  const who = event.firstName?.trim() || 'Someone'
  const what = event.courseTitle?.trim() || 'a programme'
  const money = formatNaira(event.amount)
  if (event.kind === 'enrolment') {
    return { title: `🎉 New enrolment${money ? ` · ${money}` : ''}`, body: `${who} just enrolled in ${what}.` }
  }
  if (event.kind === 'renewal') {
    return { title: `🔁 Renewal${money ? ` · ${money}` : ''}`, body: `${who} renewed ${what}.` }
  }
  if (event.kind === 'account') return { title: '🔑 New account', body: `${who} created an account.` }
  return { title: '👋 New applicant', body: `${who} gave their details${event.courseTitle ? ` for ${what}` : ''}.` }
}

/* ------------------------------------------------------------------------ */
/* One Lagos day (Yesterday, or a date the owner picks)                     */
/* ------------------------------------------------------------------------ */

/** The earliest day Pulse lets you pick (before SkillsAir's records). */
export const FIRST_DAY = '2020-01-01'

/** YYYY-MM-DD of the Lagos day containing `ms`. */
export function dayKeyOf(ms: number): string {
  return new Date(ms + LAGOS_OFFSET).toISOString().slice(0, 10)
}

/**
 * Start (UTC ms) of the Lagos day named YYYY-MM-DD, or null when it isn't a real date, is before
 * FIRST_DAY or is after today in Lagos.
 */
export function dayStartOf(key: string, now: number): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])]
  const utc = Date.UTC(y, mo, d)
  const check = new Date(utc)
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo || check.getUTCDate() !== d) return null
  if (key < FIRST_DAY || key > dayKeyOf(now)) return null
  return utc - LAGOS_OFFSET
}

/** The 14 Lagos day keys ending with the day that starts at `dayStart`. */
export function daysEnding(dayStart: number): string[] {
  return Array.from({ length: 14 }, (_, i) => dayKeyOf(dayStart - (13 - i) * DAY))
}
