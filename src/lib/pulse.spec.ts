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

const { getPulseSummary, recordPulse, recordPulseForLifecycle, recordRegistration, saveDevice } = await import('./pulse.js')
const migration = await import('../payload-migrations/20261217_090000_pulse.js')
const offerMigration = await import('../payload-migrations/20261219_090000_pulse_offer_views.js')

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

  it('counts a new learner account once per email, and never staff', async () => {
    await createTestUser(payload, { email: 'Ada@Example.test', firstName: 'Ada' })
    await waitFor(async () => (await rows(payload)).length === 1)
    await recordRegistration(payload, { email: ' ada@example.test', firstName: 'Ada' }) // same person applies later
    await createTestUser(payload, { email: 'boss@example.test', role: 'admin' })
    await new Promise((r) => setTimeout(r, 100))
    const all = await rows(payload)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ kind: 'registration', first_name: 'Ada' })
    expect(all[0]!.key).not.toContain('ada') // hashed, no email stored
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

  it('records card renewals by Paystack reference, once, and does not push them', async () => {
    await recordPulseForLifecycle(payload, { type: 'renewal_success', subscriptionId: 999, recovered: false, reference: 'T123', amount: 3148 })
    await recordPulseForLifecycle(payload, { type: 'renewal_success', subscriptionId: 999, recovered: false, reference: 'T123', amount: 3148 })
    const renewals = (await rows(payload)).filter((r) => r.kind === 'renewal')
    expect(renewals).toEqual([expect.objectContaining({ key: 'renewal:T123' })])
    expect(push.calls).toHaveLength(0)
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
    expect(all.map((r) => r.kind).sort()).toEqual(['enrolment', 'registration', 'renewal'])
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
    await recordPulse(payload, { key: 'g1', kind: 'registration', occurredAt: '2026-12-16T23:30:00Z' }) // 00:30 Lagos today

    const s = await getPulseSummary(payload, now)
    expect(s.counts.enrolment).toMatchObject({ today: 1, yesterday: 2, yesterdaySoFar: 1, month: 3, previousMonth: 1, total: 4 })
    expect(s.counts.renewal.today).toBe(1)
    expect(s.counts.registration.today).toBe(1)
    expect(s.counts.enrolment.daily.slice(-2)).toEqual([2, 1])
    expect(s.revenue).toEqual({ today: 6148, month: 11148 })
    expect(s.recent[0]).toMatchObject({ kind: 'renewal', amount: 3148 }) // newest first
    expect(s.lastId).toBeGreaterThan(0)
  })

  it('records an offer view once per applicant, the first time they open it, without a push', async () => {
    const lead = await payload.create({ collection: 'leads', data: { firstName: 'Bisi', email: 'bisi@example.test', phone: '+2348031234501', source: 'apply', course: courseId } as never, overrideAccess: true })
    await waitFor(async () => (await rows(payload)).some((r) => r.kind === 'registration'))
    await payload.update({ collection: 'leads', id: lead.id, data: { offerViewCount: 1, status: 'offer_viewed' } as never, overrideAccess: true })
    await waitFor(async () => (await rows(payload)).some((r) => r.kind === 'offer_view'))
    await payload.update({ collection: 'leads', id: lead.id, data: { offerViewCount: 2 } as never, overrideAccess: true }) // second look
    await new Promise((r) => setTimeout(r, 100))
    const views = (await rows(payload)).filter((r) => r.kind === 'offer_view')
    expect(views).toEqual([expect.objectContaining({ key: `offer:${lead.id}`, first_name: 'Bisi', course_title: 'Data Analysis' })])
    expect(push.calls).toHaveLength(0)
  })

  it('backfills applicants who already viewed their offer', async () => {
    const viewed = await payload.create({ collection: 'leads', data: { firstName: 'Seun', email: 'seun@example.test', phone: '+2348031234502', source: 'apply', course: courseId, offerViewCount: 3 } as never, overrideAccess: true })
    await payload.create({ collection: 'leads', data: { firstName: 'Ngozi', email: 'ngozi@example.test', phone: '+2348031234503', source: 'apply' } as never, overrideAccess: true })
    await new Promise((r) => setTimeout(r, 150))
    await execute(payload, sql`DELETE FROM pulse_events WHERE kind = 'offer_view'`)
    const db = { execute: (q: unknown) => execute(payload, q as never) }
    await offerMigration.up({ db } as never)
    await offerMigration.up({ db } as never) // safe to re-run
    const views = (await rows(payload)).filter((r) => r.kind === 'offer_view')
    expect(views).toEqual([expect.objectContaining({ key: `offer:${viewed.id}`, first_name: 'Seun', course_title: 'Data Analysis' })])
    const s = await getPulseSummary(payload)
    expect(s.counts.offer_view.total).toBe(1)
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
