import type { Endpoint, PayloadRequest } from 'payload'
import { asyncHandler, sendSuccess } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/authenticate.js'
import { relationId, requireCourseAccess } from '../../lib/course-access.js'
import { graceEndsAt, manualAccessEndsAt, notStartedYet, type AccessSubscription } from '../../lib/billing.js'
import { findRenewalPlan } from '../../lib/renewal.js'
import { planCharge } from '../../lib/scholarship-tiers.js'
import { isAllAccessUser } from '../../lib/all-access.js'
import { AppError } from '../../types/index.js'

/**
 * GET /api/billing/status: what the learner needs to pay for, so the dashboard can put renewal
 * and "complete your payment" in front of them everywhere (pop-up after login, banner, menu,
 * course cards, the lesson player).
 *
 * programmes: one row per programme they're enrolled in (not finished, not a free bonus):
 * - `expired`: access has ended. Renew to carry on.
 * - `grace`: a month-by-month (transfer/OPay) plan whose month has ended; access continues until `accessEndsAt`.
 * - `past_due`: a card renewal failed; access continues until `accessEndsAt`.
 * - `due_soon`: paid until `paidUntil`, within the last 7 days (month-by-month plans and plans that won't renew).
 * - `active`: nothing to do.
 * Each row carries the learner's own monthly rate (the price they enrolled at, see renewal.ts) and the link to pay.
 *
 * pending: programmes they chose (applied for, or started a checkout for) but never paid for.
 */
type State = 'active' | 'due_soon' | 'grace' | 'past_due' | 'expired'

interface Row {
  courseId: number
  slug: string
  title: string
  state: State
  billing: 'card' | 'manual' | null
  paidUntil: string | null
  accessEndsAt: string | null
  monthly: { price: number; total: number } | null
  renewUrl: string
}

const DAY = 86_400_000
const DUE_SOON_DAYS = 7
const iso = (ms: number | null | undefined) => (ms && Number.isFinite(ms) ? new Date(ms).toISOString() : null)
const ms = (value: unknown) => (value ? Date.parse(String(value)) : 0)

async function handler(req: PayloadRequest): Promise<Response> {
  const user = await requireAuth(req)
  // The all-access test account pays for nothing: no renewal or payment prompts.
  if (await isAllAccessUser(req.payload, user.id)) return sendSuccess({ programmes: [], pending: [], needsAction: false })
  const payload = req.payload
  const now = Date.now()

  const [enrolments, account] = await Promise.all([
    payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: user.id } }, { status: { not_equals: 'refunded' } }] }, limit: 100, depth: 0, overrideAccess: true }),
    payload.findByID({ collection: 'users', id: user.id, depth: 0, overrideAccess: true }).catch(() => null) as Promise<{ accessExpiresAt?: string | null } | null>,
  ])
  const courseIds = [...new Set(enrolments.docs.map((doc) => relationId(doc.course)).filter((id): id is number | string => id !== undefined))]

  const programmes: Row[] = []
  if (courseIds.length) {
    const courses = await payload.find({ collection: 'courses', where: { id: { in: courseIds } }, limit: courseIds.length, depth: 0, overrideAccess: true })
    const courseById = new Map(courses.docs.map((course) => [String(course.id), course as unknown as { id: number; slug: string; title: string; isBonus?: boolean | null }]))
    for (const enrolment of enrolments.docs as unknown as Array<{ course: unknown; status: string; subscription?: unknown }>) {
      const course = courseById.get(String(relationId(enrolment.course)))
      if (!course || course.isBonus || enrolment.status === 'completed') continue

      const subscriptionId = relationId(enrolment.subscription)
      const subscription = subscriptionId !== undefined
        ? ((await payload.findByID({ collection: 'subscriptions', id: subscriptionId, depth: 0, overrideAccess: true }).catch(() => null)) as unknown as (AccessSubscription & { billing?: 'card' | 'manual' | null; currentPeriodEnd?: string | null; lastFailedAt?: string | null; status: string }) | null)
        : null
      if (subscription && notStartedYet(subscription, now)) continue

      let hasAccess = true
      try {
        await requireCourseAccess(payload, user.id, course.id)
      } catch (err) {
        if (err instanceof AppError && err.code === 'ACCESS_EXPIRED') hasAccess = false
        else continue // not enrolled properly, inactive account, or not open yet: nothing to sell here
      }

      const end = ms(subscription?.currentPeriodEnd)
      let state: State = 'active'
      let accessEndsAt: number | null = null
      let paidUntil: number | null = end || null
      if (!hasAccess) {
        state = 'expired'
        accessEndsAt = subscription ? (subscription.billing === 'manual' ? manualAccessEndsAt(subscription.currentPeriodEnd) : ms(graceEndsAt(subscription.lastFailedAt)) || end) : ms(account?.accessExpiresAt)
      } else if (subscription?.status === 'past_due') {
        state = 'past_due'
        accessEndsAt = ms(graceEndsAt(subscription.lastFailedAt)) || null
      } else if (subscription?.billing === 'manual' && end && end <= now) {
        state = 'grace'
        accessEndsAt = manualAccessEndsAt(subscription.currentPeriodEnd)
      } else if (subscription && (subscription.billing === 'manual' || subscription.status === 'cancelled') && end && end - now <= DUE_SOON_DAYS * DAY) {
        state = 'due_soon'
      } else if (!subscription && account?.accessExpiresAt) {
        const until = ms(account.accessExpiresAt)
        paidUntil = until || null
        if (until && until - now <= DUE_SOON_DAYS * DAY) state = 'due_soon'
      }

      const plan = state === 'active' ? null : await findRenewalPlan(payload, user.id, course.id)
      const charge = plan ? planCharge(plan) : null
      programmes.push({
        courseId: course.id,
        slug: course.slug,
        title: course.title,
        state,
        billing: subscription?.billing ?? null,
        paidUntil: iso(paidUntil),
        accessEndsAt: iso(accessEndsAt),
        monthly: charge ? { price: charge.price, total: charge.total } : null,
        renewUrl: `/checkout?course=${encodeURIComponent(course.slug)}&renew=1`,
      })
    }
  }

  // Chosen but never paid: the programme on their application, or a checkout they didn't finish (last 30 days).
  const enrolled = new Set(courseIds.map(String))
  const [leads, orders] = await Promise.all([
    payload.find({ collection: 'leads', where: { and: [{ user: { equals: user.id } }, { course: { exists: true } }] }, limit: 10, sort: '-updatedAt', depth: 0, overrideAccess: true }),
    payload.find({
      collection: 'orders',
      where: { and: [{ user: { equals: user.id } }, { status: { equals: 'pending' } }, { course: { exists: true } }, { type: { in: ['course', 'subscription'] } }, { createdAt: { greater_than: new Date(now - 30 * DAY).toISOString() } }] },
      limit: 10,
      sort: '-createdAt',
      depth: 0,
      overrideAccess: true,
    }),
  ])
  const pendingIds = [...new Set([...orders.docs, ...leads.docs].map((doc) => relationId((doc as { course?: unknown }).course)).filter((id): id is number | string => id !== undefined && !enrolled.has(String(id))))]
  const pendingCourses = pendingIds.length
    ? await payload.find({ collection: 'courses', where: { and: [{ id: { in: pendingIds } }, { status: { equals: 'published' } }] }, limit: pendingIds.length, depth: 0, overrideAccess: true })
    : { docs: [] }
  const order = new Map(pendingIds.map((id, index) => [String(id), index]))
  const pending = (pendingCourses.docs as unknown as Array<{ id: number; slug: string; title: string; isBonus?: boolean | null }>)
    .filter((course) => !course.isBonus)
    .sort((a, b) => (order.get(String(a.id)) ?? 0) - (order.get(String(b.id)) ?? 0))
    .map((course) => ({ courseId: course.id, slug: course.slug, title: course.title, payUrl: `/checkout?course=${encodeURIComponent(course.slug)}` }))

  return sendSuccess({
    programmes,
    pending,
    needsAction: programmes.some((row) => row.state !== 'active') || pending.length > 0,
  })
}

export const billingStatusEndpoint: Endpoint = { path: '/billing/status', method: 'get', handler: asyncHandler(handler) }
