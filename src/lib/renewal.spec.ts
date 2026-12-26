import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { Payload } from 'payload'
import { createTestUser, describeWithDb, getTestPayload, truncate } from '../test/payload-harness.js'
import { resetFakeRedis } from '../test/fake-redis.js'
import { findRenewalPlan } from './renewal.js'
import { ownsCourseForever, requireCourseAccess } from './course-access.js'
import { planAccess } from './subscription-guards.js'
import { fulfillOrder } from './order-fulfillment.js'

vi.mock('./resend.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./resend.js')>()), sendEmail: vi.fn().mockResolvedValue('test-email') }))
vi.mock('./work-queue.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./work-queue.js')>()), enqueue: vi.fn().mockResolvedValue('task') }))

const DAY = 86_400_000

/**
 * Renewing after access ends (26 Dec 2026): learners renew at the price they enrolled at, and
 * WordPress learners whose access ran to a date can pay again and get back in.
 */
describeWithDb('renewal at the price they enrolled at', () => {
  let payload: Payload
  let courseId: number
  let serial = 0

  const plan = async (data: Record<string, unknown>) =>
    Number((await payload.create({ collection: 'plans', data: { name: `Plan ${++serial}`, course: courseId, interval: 'monthly', paystackPlanCode: `PLN_${serial}`, isActive: true, ...data } as never, overrideAccess: true })).id)
  const enrol = (student: number, data: Record<string, unknown> = {}) =>
    payload.create({ collection: 'enrollments', data: { student, course: courseId, status: 'active', ...data } as never, overrideAccess: true })
  const enrolment = async (student: number) => (await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: student } }, { course: { equals: courseId } }] }, depth: 0, overrideAccess: true })).docs[0] as unknown as Record<string, unknown>
  const expireAccount = (id: number) => payload.db.drizzle.execute(`UPDATE users SET access_expires_at = '${new Date(Date.now() - DAY).toISOString()}' WHERE id = ${id}`)

  beforeAll(async () => { payload = await getTestPayload() })
  beforeEach(async () => {
    await truncate(payload, ['access_extensions', 'enrollments', 'subscriptions', 'orders', 'plans', 'courses', 'users'])
    resetFakeRedis()
    const course = await payload.create({ collection: 'courses', data: { title: 'Data Analysis', slug: `data-${++serial}`, status: 'published', price: 100000 } as never, overrideAccess: true, context: { skipCache: true } })
    courseId = Number(course.id)
  })

  it('a WordPress learner whose access ended can pay again at ₦2,000 and gets back in', async () => {
    const legacyPlan = await plan({ kind: 'scholarship', scholarshipTier: 'legacy', price: 2000, isActive: false })
    await plan({ kind: 'scholarship', scholarshipTier: 'current', price: 3000 })
    const user = await createTestUser(payload)
    await enrol(user.id, { orderId: 'wp-4512' })
    await expireAccount(user.id)

    await expect(requireCourseAccess(payload, user.id, courseId)).rejects.toMatchObject({ code: 'ACCESS_EXPIRED' })
    // Used to say "You already own this course" and refuse payment.
    expect(await ownsCourseForever(payload, await enrolment(user.id), user.id)).toBe(false)
    expect((await findRenewalPlan(payload, user.id, courseId))?.id).toBe(legacyPlan)
    // Allowed even with no scholarship window open and the plan switched off.
    expect(await planAccess(payload, { id: legacyPlan, kind: 'scholarship', scholarshipTier: 'legacy', course: courseId, price: 2000, isActive: false }, user.id)).toMatchObject({ allowed: true })

    const order = await payload.create({ collection: 'orders', data: { user: user.id, type: 'subscription', course: courseId, plan: legacyPlan, amount: 2031, currency: 'NGN', reference: `ref-${++serial}`, status: 'success', paidAt: new Date().toISOString(), metadata: { billing: 'manual' } } as never, overrideAccess: true })
    await fulfillOrder(payload, order.id)
    // The enrolment now follows the new plan, so the old WordPress end date no longer locks them out.
    expect((await enrolment(user.id)).subscription).toBeTruthy()
    await expect(requireCourseAccess(payload, user.id, courseId)).resolves.toBeUndefined()
  })

  it('a lapsed learner renews at their old price after the fee has gone up', async () => {
    const oldPlan = await plan({ kind: 'standard', price: 25000, isActive: false })
    await plan({ kind: 'standard', price: 40000 })
    const user = await createTestUser(payload)
    const subscription = await payload.create({ collection: 'subscriptions', data: { user: user.id, plan: oldPlan, course: courseId, status: 'expired', billing: 'manual', currentPeriodStart: new Date(Date.now() - 60 * DAY).toISOString(), currentPeriodEnd: new Date(Date.now() - 30 * DAY).toISOString(), initialOrderReference: `sub-${++serial}` } as never, overrideAccess: true })
    await enrol(user.id, { orderId: 'paid-1', subscription: subscription.id })

    expect((await findRenewalPlan(payload, user.id, courseId))?.price).toBe(25000)
    expect(await planAccess(payload, { id: oldPlan, kind: 'standard', course: courseId, price: 25000, isActive: false }, user.id)).toMatchObject({ allowed: true })
  })

  it('someone who never had the plan cannot buy a switched-off price', async () => {
    const legacyPlan = await plan({ kind: 'scholarship', scholarshipTier: 'legacy', price: 2000, isActive: false })
    const user = await createTestUser(payload)
    expect(await findRenewalPlan(payload, user.id, courseId)).toBeNull()
    expect(await planAccess(payload, { id: legacyPlan, kind: 'scholarship', scholarshipTier: 'legacy', course: courseId, price: 2000, isActive: false }, user.id)).toMatchObject({ allowed: false })
  })

  it('a finished programme has nothing to renew, and a one-time owner with no end date still owns it', async () => {
    const user = await createTestUser(payload)
    await enrol(user.id, { orderId: 'paid-once', status: 'completed', completedAt: new Date().toISOString() })
    expect(await findRenewalPlan(payload, user.id, courseId)).toBeNull()
    const owner = await createTestUser(payload)
    await enrol(owner.id, { orderId: 'paid-once-2' })
    expect(await ownsCourseForever(payload, await enrolment(owner.id), owner.id)).toBe(true)
  })
})
