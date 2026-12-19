/**
 * Pulse (the owner's live numbers app): pure helpers, no database. See docs/PULSE.md.
 */
import { createHash } from 'node:crypto'

export type PulseKind = 'enrolment' | 'renewal' | 'registration' | 'offer_view'
export const PULSE_KINDS: readonly PulseKind[] = ['enrolment', 'renewal', 'registration', 'offer_view']

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
/** Lagos is UTC+1 all year (no daylight saving). */
const LAGOS_OFFSET = HOUR

/** One registration per email address, ever. Hashed so the events table holds no email. */
export function registrationKey(email: string): string {
  return `reg:${createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex')}`
}

export const enrolmentKey = (orderReference: string): string => `enrol:${orderReference}`
export const renewalKey = (reference: string): string => `renewal:${reference}`
/** One offer view per applicant: the first time they open their offer. */
export const offerViewKey = (leadId: number | string): string => `offer:${leadId}`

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
  if (event.kind === 'offer_view') {
    return { title: '👀 Offer viewed', body: `${who} opened the ${what} offer.` }
  }
  return { title: '👋 New registration', body: `${who} just registered.` }
}
