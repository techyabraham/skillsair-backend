import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { chartDays, formatNaira, noticeText, pulseBounds, registrationKey } from './pulse-core.js'

describe('pulse bounds (Lagos, UTC+1)', () => {
  it('starts the Lagos day at 23:00 UTC the evening before', () => {
    // 17 Dec 2026, 03:23 in Lagos = 02:23 UTC.
    const now = Date.parse('2026-12-17T02:23:00Z')
    const b = pulseBounds(now)
    expect(new Date(b.todayStart).toISOString()).toBe('2026-12-16T23:00:00.000Z')
    expect(new Date(b.yesterdayStart).toISOString()).toBe('2026-12-15T23:00:00.000Z')
    expect(new Date(b.yesterdaySameTime).toISOString()).toBe('2026-12-16T02:23:00.000Z')
    expect(new Date(b.monthStart).toISOString()).toBe('2026-11-30T23:00:00.000Z')
    expect(new Date(b.previousMonthStart).toISOString()).toBe('2026-10-31T23:00:00.000Z')
  })

  it('treats 23:30 UTC as the next Lagos day', () => {
    const b = pulseBounds(Date.parse('2026-12-31T23:30:00Z'))
    expect(new Date(b.todayStart).toISOString()).toBe('2026-12-31T23:00:00.000Z')
    expect(new Date(b.monthStart).toISOString()).toBe('2026-12-31T23:00:00.000Z') // 1 Jan 2027 in Lagos
  })

  it('clamps "same time last month" to the end of a shorter month', () => {
    const b = pulseBounds(Date.parse('2027-03-31T12:00:00Z'))
    expect(b.previousMonthSameTime).toBeLessThanOrEqual(b.monthStart)
  })

  it('lists 14 Lagos days ending today', () => {
    const days = chartDays(Date.parse('2026-12-17T02:23:00Z'))
    expect(days).toHaveLength(14)
    expect(days[0]).toBe('2026-12-04')
    expect(days[13]).toBe('2026-12-17')
  })
})

describe('registration key', () => {
  it('matches the migration backfill: sha256 of the lowercased, trimmed email', () => {
    const expected = createHash('sha256').update('ada@example.com').digest('hex')
    expect(registrationKey('  Ada@Example.com ')).toBe(`reg:${expected}`)
  })
})

describe('notification text', () => {
  it('names the programme, amount and first name only', () => {
    expect(noticeText({ kind: 'enrolment', amount: 3148, courseTitle: 'Data Analysis', firstName: 'Ada' })).toEqual({
      title: '🎉 New enrolment · ₦3,148',
      body: 'Ada just enrolled in Data Analysis.',
    })
  })
  it('describes an offer view', () => {
    expect(noticeText({ kind: 'offer_view', courseTitle: 'Cyber Security', firstName: 'Kunle' })).toEqual({ title: '👀 Offer viewed', body: 'Kunle opened the Cyber Security offer.' })
  })
  it('copes with missing details', () => {
    expect(noticeText({ kind: 'enrolment' })).toEqual({ title: '🎉 New enrolment', body: 'Someone just enrolled in a programme.' })
    expect(formatNaira(null)).toBe('')
  })
})
