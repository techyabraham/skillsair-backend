import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { Payload } from 'payload'
import { sql } from '@payloadcms/db-postgres'
import { createTestUser, describeWithDb, execute, getTestPayload, truncate } from '../test/payload-harness.js'

const push = vi.hoisted(() => ({ calls: [] as Array<{ endpoint: string; body: string }>, failWith: undefined as number | undefined }))
vi.mock('web-push', () => ({
  default: {
    setVapidDetails: vi.fn(),
    sendNotification: vi.fn(async (sub: { endpoint: string }, body: string) => {
      if (push.failWith) throw Object.assign(new Error('gone'), { statusCode: push.failWith })
      push.calls.push({ endpoint: sub.endpoint, body })
    }),
  },
}))

const { clearDayCache, clearFunnelCache, getPulseDay, getPulseHealth, getPulseSummary, recordPulse, recordPulseForLifecycle, saveDevice, sendPulsePush } = await import('./pulse.js')
const funnelMigration = await import('../payload-migrations/20261221_090000_pulse_funnel.js')
const migration = await import('../payload-migrations/20261217_090000_pulse.js')

const waitFor = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 50; i += 1) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timed out')
}
const rows = (payload: Payload) => execute<{ key: string; kind: string; amount: string | null; course_title: string | null; first_name: string | null }>(payload, sql`SELECT key, kind, amount, course_title, first_name FROM pulse_events ORDER BY id`)

describeWithDb('Pulse (owner numbers)', () => {
  let payload: Payload
  let courseId: number

  beforeAll(async () => { payload = await getTestPayload() })
  beforeEach(async () => {
    await truncate(payload, ['pulse_events', 'pulse_devices', 'orders', 'subscriptions', 'leads', 'users', 'courses'])
    push.calls.length = 0
    push.failWith = undefined
    process.env.PULSE_VAPID_PUBLIC_KEY = 'test-public'
    process.env.PULSE_VAPID_PRIVATE_KEY = 'test-private'
    courseId = Number((await payload.create({ collection: 'courses', data: { title: 'Data Analysis', slug: 'data-analysis-pulse', status: 'published', price: 50000 } as never, overrideAccess: true, context: { skipCache: true } })).id)
  })

  const insertOrder = async (userId: number, reference: string, extra: { metadata?: object; status?: string; type?: string } = {}) => {
    const [row] = await execute<{ id: number }>(payload, sql`
      INSERT INTO orders (user_id, type, course_id, amount, currency, status, reference, paid_at, metadata, updated_at, created_at)
      VALUES (${userId}, ${extra.type ?? 'subscription'}, ${courseId}, 3148, 'NGN', ${extra.status ?? 'success'}, ${reference}, now(),
              ${extra.metadata ? JSON.stringify(extra.metadata) : null}::jsonb, now(), now())
      RETURNING id`)
    return Number(row!.id)
  }

  const newLead = (data: Record<string, unknown>) =>
    payload.create({ collection: 'leads', data: { phone: `+2348031${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`, source: 'apply', ...data } as never, overrideAccess: true })

  it('records each new applicant (with the form they used) and each new learner account, never staff', async () => {
    const lead = await newLead({ firstName: 'Ada', email: 'ada@example.test', source: 'quiz', course: courseId })
    const learner = await createTestUser(payload, { email: 'ada@example.test', firstName: 'Ada' })
    await createTestUser(payload, { email: 'boss@example.test', role: 'admin' })
    await waitFor(async () => (await rows(payload)).length === 2)
    await new Promise((r) => setTimeout(r, 100))
    const all = await execute<{ key: string; kind: string; source: string | null; course_title: string | null }>(payload, sql`SELECT key, kind, source, course_title FROM pulse_events ORDER BY id`)
    expect(all).toEqual([
      expect.objectContaining({ key: `applicant:${lead.id}`, kind: 'applicant', source: 'quiz', course_title: 'Data Analysis' }),
      expect.objectContaining({ key: `account:${learner.id}`, kind: 'account' }),
    ])
  })

  it('shows where people stopped, by where they came from', async () => {
    await newLead({ firstName: 'Saw', email: 'saw@example.test', source: 'apply' }) // saw the offer, went back
    await newLead({ firstName: 'Acc', email: 'acc@example.test', source: 'quiz' })
    await createTestUser(payload, { email: 'acc@example.test' }) // account, stopped at payment (linked by email)
    const payer = await createTestUser(payload, { email: 'pay@example.test' })
    await newLead({ firstName: 'Pay', email: 'pay@example.test', source: 'apply', user: payer.id })
    await insertOrder(payer.id, 'SAS-PAID-1') // paid
    await newLead({ firstName: 'Cur', email: 'cur@example.test', source: 'curriculum_request' })
    await createTestUser(payload, { email: 'direct@example.test' }) // account without applying
    await createTestUser(payload, { email: 'staff@example.test', role: 'admin' }) // not counted
    clearFunnelCache()
    const s = await getPulseSummary(payload)
    expect(s.funnel.total).toEqual([
      { source: 'apply', details: 1, account: 0, paid: 1 },
      { source: 'quiz', details: 0, account: 1, paid: 0 },
      { source: 'curriculum_request', details: 1, account: 0, paid: 0 },
      { source: 'direct', details: 0, account: 1, paid: 0 },
    ])
    expect(s.funnel.today).toEqual(s.funnel.total)
  })

  it('backfills applicants and accounts with their exact times', async () => {
    const lead = await newLead({ firstName: 'Old', email: 'oldlead@example.test', source: 'contact' })
    const learner = await createTestUser(payload, { email: 'oldacc@example.test' })
    await createTestUser(payload, { email: 'staff2@example.test', role: 'admin' })
    await new Promise((r) => setTimeout(r, 150))
    await execute(payload, sql`TRUNCATE pulse_events`)
    const db = { execute: (q: unknown) => execute(payload, q as never) }
    await funnelMigration.up({ db } as never)
    await funnelMigration.up({ db } as never) // safe to re-run
    const all = await execute<{ key: string; source: string | null }>(payload, sql`SELECT key, source FROM pulse_events ORDER BY key`)
    expect(all).toEqual([{ key: `account:${learner.id}`, source: null }, { key: `applicant:${lead.id}`, source: 'contact' }])
  })

  it('records an enrolment from the payment event once, and notifies admin devices', async () => {
    const learner = await createTestUser(payload, { firstName: 'Tobi' })
    const admin = await createTestUser(payload, { role: 'admin' })
    await saveDevice(payload, admin.id, { endpoint: 'https://push.example/abc', keys: { p256dh: 'k', auth: 'a' } })
    const orderId = await insertOrder(learner.id, 'SAS-ENROL-1')

    await recordPulseForLifecycle(payload, { type: 'first_payment_success', userId: learner.id, courseId, orderId })
    await recordPulseForLifecycle(payload, { type: 'first_payment_success', userId: learner.id, courseId, orderId }) // retried webhook
    await waitFor(async () => push.calls.length === 1)

    const enrolments = (await rows(payload)).filter((r) => r.kind === 'enrolment')
    expect(enrolments).toEqual([expect.objectContaining({ key: 'enrol:SAS-ENROL-1', course_title: 'Data Analysis', first_name: 'Tobi' })])
    expect(Number(enrolments[0]!.amount)).toBe(3148)
    expect(JSON.parse(push.calls[0]!.body)).toMatchObject({ title: '🎉 New enrolment · ₦3,148', body: 'Tobi just enrolled in Data Analysis.' })
  })

  it('records card renewals by Paystack reference, once, and sends a renewal alert', async () => {
    const admin = await createTestUser(payload, { role: 'admin' })
    await saveDevice(payload, admin.id, { endpoint: 'https://push.example/renew', keys: { p256dh: 'k', auth: 'a' } })
    await recordPulseForLifecycle(payload, { type: 'renewal_success', subscriptionId: 999, recovered: false, reference: 'T123', amount: 3148 })
    await recordPulseForLifecycle(payload, { type: 'renewal_success', subscriptionId: 999, recovered: false, reference: 'T123', amount: 3148 }) // retried webhook
    await waitFor(async () => push.calls.length === 1)
    await new Promise((r) => setTimeout(r, 100))
    const renewals = (await rows(payload)).filter((r) => r.kind === 'renewal')
    expect(renewals).toEqual([expect.objectContaining({ key: 'renewal:T123' })])
    expect(push.calls).toHaveLength(1)
    expect(JSON.parse(push.calls[0]!.body)).toMatchObject({ title: '🔁 Renewal · ₦3,148', kind: 'renewal', tag: 'renewal:T123' })
  })

  it('never alerts for applicants or new accounts', async () => {
    const admin = await createTestUser(payload, { role: 'admin' })
    await saveDevice(payload, admin.id, { endpoint: 'https://push.example/quiet', keys: { p256dh: 'k', auth: 'a' } })
    await recordPulse(payload, { key: 'applicant:1', kind: 'applicant' })
    await recordPulse(payload, { key: 'account:1', kind: 'account' })
    await new Promise((r) => setTimeout(r, 100))
    expect(push.calls).toHaveLength(0)
  })

  it('removes a phone registered with other keys (403) so it re-registers, and notes other errors', async () => {
    const admin = await createTestUser(payload, { role: 'admin' })
    await saveDevice(payload, admin.id, { endpoint: 'https://push.example/old-keys', keys: { p256dh: 'k', auth: 'a' } })
    push.failWith = 403
    const stale = await sendPulsePush(payload, { kind: 'enrolment' })
    expect(stale).toMatchObject({ sent: 0, failed: 1, removed: 1 })
    expect(await execute(payload, sql`SELECT id FROM pulse_devices`)).toHaveLength(0)

    await saveDevice(payload, admin.id, { endpoint: 'https://push.example/flaky', keys: { p256dh: 'k', auth: 'a' } })
    push.failWith = 500
    await sendPulsePush(payload, { kind: 'enrolment' })
    const health = await getPulseHealth(payload, admin.id, 'https://push.example/flaky')
    expect(health.thisDevice).toMatchObject({ registered: true, lastSentAt: null })
    expect(health.thisDevice?.lastError).toMatch(/^500/)
    push.failWith = undefined
    await sendPulsePush(payload, { kind: 'enrolment' })
    const after = await getPulseHealth(payload, admin.id, 'https://push.example/flaky')
    expect(after.thisDevice).toMatchObject({ registered: true, lastError: null })
    expect(after.thisDevice?.lastSentAt).not.toBeNull()
  })

  it('reports keys, database and this phone in the alert check', async () => {
    const admin = await createTestUser(payload, { role: 'admin' })
    const health = await getPulseHealth(payload, admin.id, 'https://push.example/none')
    expect(health).toMatchObject({ keys: true, database: { ready: true, missing: [] }, thisDevice: { registered: false }, yourDevices: 0 })
    delete process.env.PULSE_VAPID_PRIVATE_KEY
    expect((await getPulseHealth(payload, admin.id)).keys).toBe(false)
  })

  it('still records and alerts before the funnel migration has run (no source column)', async () => {
    const admin = await createTestUser(payload, { role: 'admin' })
    await saveDevice(payload, admin.id, { endpoint: 'https://push.example/early', keys: { p256dh: 'k', auth: 'a' } })
    await execute(payload, sql`ALTER TABLE pulse_events DROP COLUMN source`)
    try {
      expect(await recordPulse(payload, { key: 'enrol:EARLY', kind: 'enrolment', amount: 3148, source: 'apply' })).toBe(true)
      await waitFor(async () => push.calls.length === 1)
      clearFunnelCache()
      const s = await getPulseSummary(payload)
      expect(s.recent[0]).toMatchObject({ kind: 'enrolment', source: null })
    } finally {
      await execute(payload, sql`ALTER TABLE pulse_events ADD COLUMN IF NOT EXISTS source varchar`)
    }
  })

  it('backfills enrolments, transfer renewals and registrations from existing data', async () => {
    const learner = await createTestUser(payload, { email: 'old@example.test', firstName: 'Old' })
    await insertOrder(learner.id, 'SAS-OLD-1')
    await insertOrder(learner.id, 'SAS-OLD-2', { metadata: { renewsSubscriptionId: 7 } })
    await insertOrder(learner.id, 'SAS-OLD-3', { status: 'failed' })
    await insertOrder(learner.id, 'SAS-CERT', { type: 'certificate' })
    await new Promise((r) => setTimeout(r, 100))
    await execute(payload, sql`TRUNCATE pulse_events`)

    await migration.up({ db: { execute: (q: unknown) => execute(payload, q as never) } } as never)
    await migration.up({ db: { execute: (q: unknown) => execute(payload, q as never) } } as never) // safe to re-run

    const all = await rows(payload)
    expect(all.map((r) => r.kind).filter((k) => k !== 'account').sort()).toEqual(['enrolment', 'registration', 'renewal']) // first release's backfill
    expect(all.map((r) => r.key)).toEqual(expect.arrayContaining(['enrol:SAS-OLD-1', 'renewal:SAS-OLD-2']))
    expect(push.calls).toHaveLength(0)
  })

  it('summarises today, yesterday-so-far, the month and 14 days', async () => {
    const now = Date.parse('2026-12-17T10:00:00Z') // 11:00 in Lagos
    await recordPulse(payload, { key: 'e1', kind: 'enrolment', occurredAt: '2026-12-17T08:00:00Z', amount: 3000 })
    await recordPulse(payload, { key: 'e2', kind: 'enrolment', occurredAt: '2026-12-16T09:00:00Z', amount: 2500 }) // yesterday, before this time
    await recordPulse(payload, { key: 'e3', kind: 'enrolment', occurredAt: '2026-12-16T20:00:00Z', amount: 2500 }) // yesterday, later
    await recordPulse(payload, { key: 'e4', kind: 'enrolment', occurredAt: '2026-11-20T09:00:00Z', amount: 2500 }) // last month
    await recordPulse(payload, { key: 'r1', kind: 'renewal', occurredAt: '2026-12-17T09:00:00Z', amount: 3148 })
    await recordPulse(payload, { key: 'g1', kind: 'applicant', occurredAt: '2026-12-16T23:30:00Z' }) // 00:30 Lagos today

    const s = await getPulseSummary(payload, now)
    expect(s.counts.enrolment).toMatchObject({ today: 1, yesterday: 2, yesterdaySoFar: 1, month: 3, previousMonth: 1, total: 4 })
    expect(s.counts.renewal.today).toBe(1)
    expect(s.counts.applicant.today).toBe(1)
    expect(s.counts.enrolment.daily.slice(-2)).toEqual([2, 1])
    expect(s.revenue).toEqual({ today: 6148, month: 11148 })
    expect(s.recent[0]).toMatchObject({ kind: 'renewal', amount: 3148 }) // newest first
    expect(s.lastId).toBeGreaterThan(0)
  })

  it('shows one past day: its numbers, the day before, money, events and who came in', async () => {
    const now = Date.parse('2026-12-29T08:00:00Z')
    clearDayCache()
    // 28 Dec in Lagos runs 27 Dec 23:00 UTC → 28 Dec 23:00 UTC.
    await recordPulse(payload, { key: 'e-28a', kind: 'enrolment', occurredAt: '2026-12-27T23:10:00Z', amount: 3148, firstName: 'Ada' }) // 00:10 on the 28th
    await recordPulse(payload, { key: 'e-28b', kind: 'enrolment', occurredAt: '2026-12-28T15:00:00Z', amount: 2640 })
    await recordPulse(payload, { key: 'r-28', kind: 'renewal', occurredAt: '2026-12-28T10:00:00Z', amount: 3148 })
    await recordPulse(payload, { key: 'e-27', kind: 'enrolment', occurredAt: '2026-12-27T12:00:00Z', amount: 3148 }) // the day before
    await recordPulse(payload, { key: 'e-29', kind: 'enrolment', occurredAt: '2026-12-28T23:05:00Z', amount: 3148 }) // 00:05 on the 29th: not the 28th
    const lead = await newLead({ firstName: 'Kunle', email: 'kunle@example.test', source: 'quiz' })
    await execute(payload, sql`UPDATE leads SET created_at = '2026-12-28T09:00:00Z' WHERE id = ${lead.id}`)

    const day = await getPulseDay(payload, '2026-12-28', now)
    expect(day).not.toBeNull()
    expect(day!.previousDate).toBe('2026-12-27')
    expect(day!.counts.enrolment).toMatchObject({ day: 2, previousDay: 1 })
    expect(day!.counts.enrolment.daily.slice(-2)).toEqual([1, 2])
    expect(day!.counts.renewal.day).toBe(1)
    expect(day!.revenue).toBe(3148 + 2640 + 3148)
    expect(day!.events.map((e) => e.kind)).toEqual(['enrolment', 'renewal', 'enrolment'])
    expect(day!.funnel).toEqual([{ source: 'quiz', details: 1, account: 0, paid: 0 }])
    expect(await getPulseDay(payload, '2026-12-30', now)).toBeNull() // future
  })

  it('removes a device the push service says is gone', async () => {
    const admin = await createTestUser(payload, { role: 'admin' })
    await saveDevice(payload, admin.id, { endpoint: 'https://push.example/gone', keys: { p256dh: 'k', auth: 'a' } })
    push.failWith = 410
    const { sendPulsePush } = await import('./pulse.js')
    await sendPulsePush(payload, { kind: 'enrolment' })
    expect(await execute(payload, sql`SELECT id FROM pulse_devices`)).toHaveLength(0)
  })
})
