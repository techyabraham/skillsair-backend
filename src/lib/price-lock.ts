import type { Payload } from 'payload'
import { relationId } from './leads.js'
import { planTier, type ScholarshipTier } from './scholarship-tiers.js'

/**
 * The Access Scholarship price lock (owner's rules, 2026-10-17):
 *
 * - **restart**: someone who started a programme on the ₦2,000-a-month scholarship plan and
 *   hasn't finished it can restart that same programme at ₦2,000 a month at any time, even
 *   when no scholarship window is open. No deadline.
 * - **next_programme**: someone who finished a programme (and joined on the scholarship) can
 *   start a different programme at ₦2,000 a month within NEXT_PROGRAMME_LOCK_DAYS (default 3)
 *   of finishing. After that, a new programme costs the price of the day.
 *
 * Year-end cohort (owner's rules, 2026-12-02): the Access Scholarship now has three tiers (see
 * scholarship-tiers.ts) and a learner keeps the tier and the exact price they joined on (the owner
 * can change the fee later; nobody who already joined is affected). Everyone who joined before it
 * is on the ₦2,000 `legacy` tier, so their rate does not change. The lock decision below is
 * unchanged; `lockedTier` says which price it applies to.
 */
export type PriceLockReason = 'restart' | 'next_programme'

export interface PriceLock {
  locked: boolean
  reason: PriceLockReason | null
  /** When the lock ends (next_programme only); null means it doesn't expire. */
  endsAt: string | null
}

export interface LockSubscription {
  course: number
  priceLocked: boolean
  /** The tier of the plan they joined on. Missing means `legacy`: every lock before the year-end cohort. */
  tier?: ScholarshipTier | null
  /** The monthly price of the plan they joined on (before VAT). The owner can change the fee later; this is what they keep. */
  price?: number | null
}

export interface LockEnrollment {
  course: number
  status: string
  completedAt?: string | null
}

export const NO_LOCK: PriceLock = { locked: false, reason: null, endsAt: null }

export function nextProgrammeLockDays(): number {
  const value = Number(process.env.NEXT_PROGRAMME_LOCK_DAYS ?? 3)
  return Number.isFinite(value) && value >= 0 ? value : 3
}

export function resolvePriceLock(
  courseId: number,
  subscriptions: LockSubscription[],
  enrollments: LockEnrollment[],
  now = Date.now(),
  lockDays = nextProgrammeLockDays(),
): PriceLock {
  const joinedOnScholarship = subscriptions.some((subscription) => subscription.priceLocked)
  if (!joinedOnScholarship) return NO_LOCK

  const thisEnrollment = enrollments.find((enrollment) => enrollment.course === courseId)
  if (thisEnrollment?.status === 'completed') return NO_LOCK

  const lockedHere = subscriptions.some((subscription) => subscription.course === courseId && subscription.priceLocked)
  if (lockedHere) return { locked: true, reason: 'restart', endsAt: null }

  const latestCompletion = enrollments
    .filter((enrollment) => enrollment.course !== courseId && enrollment.status === 'completed' && enrollment.completedAt)
    .map((enrollment) => Date.parse(enrollment.completedAt ?? ''))
    .filter((time) => Number.isFinite(time))
    .sort((a, b) => b - a)[0]
  if (latestCompletion === undefined) return NO_LOCK
  const endsAt = latestCompletion + lockDays * 86_400_000
  return endsAt > now ? { locked: true, reason: 'next_programme', endsAt: new Date(endsAt).toISOString() } : NO_LOCK
}

/** The rate a locked learner keeps: the tier and, once known, the exact monthly price they joined on. */
export interface LockedRate {
  tier: ScholarshipTier
  /** null means "whatever the current fee is": a coupon learner's next programme, and old legacy locks. */
  price: number | null
}

/**
 * The rate a locked learner keeps, or null when there is no lock.
 *
 * - **restart**: the rate they joined this programme on (the cheapest, if they joined more than once).
 * - **next_programme**: the rate they joined on. A `coupon` learner's next programme is the `current`
 *   price of the day: the coupon is for the programme they bought, not for everything after it.
 *
 * The price is part of the rate because the owner can change the fee: someone who joined at ₦2,500
 * keeps ₦2,500 after the fee moves to ₦3,000, and a new learner never gets the old fee.
 */
export function lockedRate(lock: PriceLock, courseId: number, subscriptions: LockSubscription[]): LockedRate | null {
  if (!lock.locked) return null
  const locked = subscriptions.filter((subscription) => subscription.priceLocked)
  const cheapest = (list: LockSubscription[]) => [...list].sort((a, b) => (a.price ?? 0) - (b.price ?? 0))[0]
  const rateOf = (subscription: LockSubscription): LockedRate => ({ tier: subscription.tier ?? 'legacy', price: subscription.price ?? null })
  if (lock.reason === 'restart') {
    const here = cheapest(locked.filter((subscription) => subscription.course === courseId))
    if (here) return rateOf(here)
  }
  const overall = cheapest(locked)
  if (!overall) return null
  const rate = rateOf(overall)
  return rate.tier === 'coupon' ? { tier: 'current', price: null } : rate
}

/** The scholarship tier a locked learner keeps (see `lockedRate`), or null when there is no lock. */
export function lockedTier(lock: PriceLock, courseId: number, subscriptions: LockSubscription[]): ScholarshipTier | null {
  return lockedRate(lock, courseId, subscriptions)?.tier ?? null
}

export type TieredPriceLock = PriceLock & { tier: ScholarshipTier | null; price: number | null }

/** Loads the learner's subscriptions and enrolments and applies the rules above. */
export async function getPriceLock(payload: Payload, userId: number, courseId: number, now = Date.now()): Promise<TieredPriceLock> {
  const [subscriptions, enrollments] = await Promise.all([
    payload.find({ collection: 'subscriptions', where: { user: { equals: userId } }, limit: 200, depth: 0, overrideAccess: true }),
    payload.find({ collection: 'enrollments', where: { student: { equals: userId } }, limit: 200, depth: 0, overrideAccess: true }),
  ])
  const planIds = [...new Set(subscriptions.docs.map((doc) => relationId(doc.plan)).filter((id): id is number => id !== undefined))]
  const plans = planIds.length
    ? await payload.find({ collection: 'plans', where: { id: { in: planIds } }, limit: planIds.length, depth: 0, overrideAccess: true })
    : { docs: [] }
  const rateByPlan = new Map<string, { tier: ScholarshipTier; price: number }>()
  for (const plan of plans.docs as unknown as Array<{ id: number | string; kind?: string | null; scholarshipTier?: string | null; price: number }>) {
    const tier = planTier(plan)
    if (tier !== 'standard') rateByPlan.set(String(plan.id), { tier, price: Number(plan.price) })
  }
  const lockSubscriptions: LockSubscription[] = subscriptions.docs.map((doc) => ({
    course: Number(relationId(doc.course)),
    priceLocked: Boolean((doc as { priceLocked?: boolean | null }).priceLocked),
    tier: rateByPlan.get(String(relationId(doc.plan)))?.tier ?? null,
    price: rateByPlan.get(String(relationId(doc.plan)))?.price ?? null,
  }))
  const lock = resolvePriceLock(
    courseId,
    lockSubscriptions,
    enrollments.docs.map((doc) => ({ course: Number(relationId(doc.course)), status: String(doc.status), completedAt: (doc as { completedAt?: string | null }).completedAt ?? null })),
    now,
  )
  const rate = lockedRate(lock, courseId, lockSubscriptions)
  return { ...lock, tier: rate?.tier ?? null, price: rate?.price ?? null }
}

/** True if the user has ever joined a programme on the Access Scholarship plan. */
export async function hasPriceLock(payload: Payload, userId: number): Promise<boolean> {
  const result = await payload.find({
    collection: 'subscriptions',
    where: { and: [{ user: { equals: userId } }, { priceLocked: { equals: true } }] },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  return result.totalDocs > 0
}
