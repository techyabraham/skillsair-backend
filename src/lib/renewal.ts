import type { Payload } from 'payload'
import { relationId } from './course-access.js'
import { planTier } from './scholarship-tiers.js'

/**
 * Renewing at the price you enrolled at (owner's rule, 26 Dec 2026): a learner who has had a plan
 * for a programme keeps that plan's price whenever they come back to it, whatever the fee is now,
 * whether or not a scholarship window is open, and even if the owner has since switched that plan off.
 *
 * - **Had a plan for this programme** (any status, card or transfer): the cheapest plan they have
 *   been on for it. Each fee change makes a new plan and switches the old one off, so the old plan
 *   row still carries the old price.
 * - **Moved over from WordPress with a dated access end** (an enrolment with no plan, and
 *   `accessExpiresAt` on the account): the programme's ₦2,000 `legacy` scholarship plan, the rate
 *   everyone who joined before the year-end cohort is on.
 * - **Finished the programme**: nothing to renew (a new programme follows the usual price-lock rules).
 * - **Enrolled from Studio without paying, or never enrolled**: no renewal rate; the offer of the day applies.
 */
export interface RenewalPlan {
  id: number
  price: number
  interval: 'monthly' | 'annually'
  kind?: 'scholarship' | 'standard' | null
  scholarshipTier?: 'legacy' | 'current' | 'coupon' | null
  paystackPlanCode?: string | null
  isActive?: boolean | null
  course?: unknown
}

const cheapest = (plans: RenewalPlan[]): RenewalPlan | null => [...plans].sort((a, b) => Number(a.price) - Number(b.price))[0] ?? null

export async function findRenewalPlan(payload: Payload, userId: number | string, courseId: number | string): Promise<RenewalPlan | null> {
  const enrolments = await payload.find({
    collection: 'enrollments',
    where: { and: [{ student: { equals: userId } }, { course: { equals: courseId } }, { status: { not_equals: 'refunded' } }] },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  const enrolment = enrolments.docs[0] as { status?: string; subscription?: unknown; orderId?: string | null } | undefined
  if (enrolment?.status === 'completed') return null

  const subscriptions = await payload.find({
    collection: 'subscriptions',
    where: { and: [{ user: { equals: userId } }, { course: { equals: courseId } }] },
    limit: 50,
    depth: 0,
    overrideAccess: true,
  })
  const planIds = [...new Set(subscriptions.docs.map((doc) => relationId(doc.plan)).filter((id): id is number | string => id !== undefined))]
  if (planIds.length) {
    const plans = await payload.find({ collection: 'plans', where: { id: { in: planIds } }, limit: planIds.length, depth: 0, overrideAccess: true })
    const monthly = (plans.docs as unknown as RenewalPlan[]).filter((plan) => plan.interval === 'monthly')
    const own = cheapest(monthly.length ? monthly : (plans.docs as unknown as RenewalPlan[]))
    if (own) return own
  }

  // A WordPress learner: enrolled, no plan on record, access that ran to a date.
  if (enrolment && !enrolment.subscription) {
    const user = (await payload.findByID({ collection: 'users', id: userId, depth: 0, overrideAccess: true }).catch(() => null)) as { accessExpiresAt?: string | null } | null
    if (user?.accessExpiresAt) {
      const legacy = await payload.find({
        collection: 'plans',
        where: { and: [{ course: { equals: courseId } }, { kind: { equals: 'scholarship' } }, { interval: { equals: 'monthly' } }] },
        limit: 50,
        depth: 0,
        overrideAccess: true,
      })
      return cheapest((legacy.docs as unknown as RenewalPlan[]).filter((plan) => planTier(plan) === 'legacy'))
    }
  }
  return null
}

/** True if `planId` is this learner's own renewal plan for the plan's programme. */
export async function isRenewalPlan(payload: Payload, userId: number | string, plan: { id: number | string; course?: unknown }): Promise<boolean> {
  const courseId = relationId(plan.course)
  if (courseId === undefined) return false
  const own = await findRenewalPlan(payload, userId, courseId)
  return own !== null && String(own.id) === String(plan.id)
}
