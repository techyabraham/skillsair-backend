import { findRenewalPlan } from './renewal.js'
import type { Payload } from 'payload'
import { certificatePrice, getScholarshipWindow, oneOffCoursePrice, windowIsOpen } from './pricing.js'
import { NO_LOCK, getPriceLock, type PriceLockReason } from './price-lock.js'
import { oneOffCharge, planCharge, planTier, type PlanTier, type ScholarshipTier } from './scholarship-tiers.js'
import { checkCoupon, COUPON_MESSAGES, normalizeCouponCode } from './coupons.js'
import { chargeFor, type Charge } from './charges.js'
import { loadStartOptions } from './subscription-checkout.js'
import type { StartOption } from './start-options.js'

export interface OfferCourseDoc {
  id: number
  title: string
  slug: string
  status: 'draft' | 'published'
  price: number
  standardPrice?: number | null
  standardMonthlyPrice?: number | null
  durationMonths?: number | null
  weeklyHours?: number | null
  phoneFriendly?: boolean | null
  requirements?: Array<{ requirement?: string | null }> | null
  objectives?: Array<{ objective?: string | null }> | null
  categories?: Array<number | { id: number; name?: string; slug?: string }> | null
}

/** What the learner is shown and charged, broken down: price + VAT + Paystack fee = total. */
export type PriceBreakdown = Pick<Charge, 'price' | 'vat' | 'vatRate' | 'fee' | 'total'>

export interface OfferCoupon {
  code: string
  applied: boolean
  /** Why it did not apply, or null when it did. */
  message: string | null
  /** Places left right now, when the code is valid. */
  remaining: number | null
  endsAt: string | null
}

export interface Offer {
  courseId: number
  slug: string
  programme: string
  school: string
  schoolSlug: string
  /** Access Scholarship price per month (charged monthly while subscribed). */
  price: number
  /** Standard fee, paid once. */
  standardPrice: number
  standardMonthlyPrice: number | null
  /** What a new learner pays now: the monthly scholarship price, or the one-off standard fee. */
  effectivePrice: number
  /** "monthly" while a window is open (scholarship plan), otherwise "once". */
  billing: 'monthly' | 'once'
  /** The scholarship plan this learner can start (null if there is none for them yet). For a returning learner, their own earlier plan (see renewal.ts). */
  scholarshipPlanId: number | null
  /** True when this is a returning learner renewing at the price they enrolled at. */
  renewal: boolean
  /** Which scholarship price that plan is: legacy ₦2,000 (locked), current (the fee set in Studio) or a coupon's price. */
  tier: ScholarshipTier | null
  /** What they pay each month on the scholarship plan, with VAT and the Paystack fee shown separately. */
  monthlyCharge: PriceBreakdown | null
  /** The standard one-off fee with VAT and the Paystack fee. */
  standardCharge: PriceBreakdown
  /** The standard monthly plan with VAT and the Paystack fee, when there is one. */
  standardMonthlyCharge: PriceBreakdown | null
  /** The coupon code they entered and whether it applied. */
  coupon: OfferCoupon | null
  /** When they can start: Immediately, plus any dated cohort starts. */
  startOptions: StartOption[]
  /** Standard monthly plan (₦40,000/month), offered when no window is open. */
  standardPlanId: number | null
  windowOpen: boolean
  /** The coupon master switch in Studio. When false the site hides the coupon box and codes are refused. */
  couponsEnabled: boolean
  closesAt: string | null
  /** The learner keeps ₦2,000 a month regardless of the window (see price-lock.ts). */
  priceLocked: boolean
  priceLockReason: PriceLockReason | null
  /** Only for next_programme: start before this to keep the rate. */
  priceLockEndsAt: string | null
  cohortLabel: string
  durationMonths: number
  weeklyHours: number
  requirements: string[]
  objectives: string[]
  phoneFriendly: boolean
  phoneFriendlyAlternatives: Array<{ title: string; slug: string }>
  certificatePrice: number
  laptopsPerCohort: number
}

export async function findPublishedCourseBySlug(payload: Payload, slug: string): Promise<OfferCourseDoc | null> {
  const result = await payload.find({
    collection: 'courses',
    where: { and: [{ slug: { equals: slug } }, { status: { equals: 'published' } }] },
    limit: 1,
    depth: 1,
    overrideAccess: true,
  })
  return (result.docs[0] as unknown as OfferCourseDoc | undefined) ?? null
}

export async function phoneFriendlyAlternatives(payload: Payload, excludeId?: number): Promise<Array<{ title: string; slug: string }>> {
  const result = await payload.find({
    collection: 'courses',
    where: {
      and: [
        { status: { equals: 'published' } },
        { phoneFriendly: { equals: true } },
        ...(excludeId ? [{ id: { not_equals: excludeId } }] : []),
      ],
    },
    sort: 'title',
    limit: 8,
    depth: 0,
    overrideAccess: true,
  })
  return (result.docs as unknown as OfferCourseDoc[]).map((course) => ({ title: course.title, slug: course.slug }))
}

interface PlanRow {
  id: number
  price: number
  interval: 'monthly' | 'annually'
  kind?: 'scholarship' | 'standard' | null
  scholarshipTier?: 'legacy' | 'current' | 'coupon' | null
  paystackPlanCode?: string | null
}

const breakdown = (charge: Charge): PriceBreakdown => ({ price: charge.price, vat: charge.vat, vatRate: charge.vatRate, fee: charge.fee, total: charge.total })

/** The programme's monthly plans: the ones on sale, or (for a learner locked to an older fee) every one, including plans the owner has switched off. */
async function coursePlans(payload: Payload, courseId: number, options: { includeInactive?: boolean } = {}): Promise<PlanRow[]> {
  const result = await payload.find({
    collection: 'plans',
    where: { and: [{ course: { equals: courseId } }, ...(options.includeInactive ? [] : [{ isActive: { equals: true } }]), { interval: { equals: 'monthly' } }] },
    limit: 100,
    depth: 0,
    overrideAccess: true,
  })
  return (result.docs as unknown as PlanRow[]).filter((plan) => Boolean(plan.paystackPlanCode))
}

/**
 * What this person is offered. The server decides which scholarship plan applies:
 *
 *  - a learner with a locked rate sees the plan they joined on, at the price they joined at (₦2,000 for
 *    everyone who joined before the year-end cohort), even with the window closed and even if the fee has changed;
 *  - otherwise, with the window open, a valid coupon (while coupons are on) shows the coupon's plan and no coupon shows the plan at the fee set in Studio;
 *  - with the window closed they see the standard fee.
 *
 * `userId` (when known) lets a locked rate apply. `couponCode` is whatever the learner typed or
 * arrived with; an invalid one never changes the price and says why.
 */
export async function buildOffer(payload: Payload, course: OfferCourseDoc, userId?: number, options: { couponCode?: unknown; now?: number } = {}): Promise<Offer> {
  const now = options.now ?? Date.now()
  const window = await getScholarshipWindow(payload)
  const open = windowIsOpen(window, now)
  const plans = await coursePlans(payload, course.id)
  const scholarshipPlans = plans.filter((plan) => plan.kind === 'scholarship')
  const planOfTier = (tier: ScholarshipTier) => scholarshipPlans.find((plan) => planTier(plan) === tier)
  const standardPlan = plans.find((plan) => plan.kind !== 'scholarship')
  const school = (course.categories ?? []).find(
    (category): category is { id: number; name?: string; slug?: string } => typeof category === 'object' && category !== null,
  )
  const standardPrice = oneOffCoursePrice(course)
  const lock = userId ? await getPriceLock(payload, userId, course.id, now) : { ...NO_LOCK, tier: null }
  // A returning learner renews at the price they enrolled at, whatever the fee or window is now.
  const renewal = userId ? await findRenewalPlan(payload, userId, course.id) : null

  let scholarshipPlan: PlanRow | undefined
  let coupon: OfferCoupon | null = null
  const typed = options.couponCode
  const hasCode = typeof typed === 'string' && typed.trim() !== ''
  if (renewal) {
    scholarshipPlan = renewal as unknown as PlanRow
    if (hasCode) coupon = { code: normalizeCouponCode(typed) ?? String(typed).slice(0, 32), applied: false, message: 'You already have your own rate for this programme, so no coupon is needed.', remaining: null, endsAt: null }
  } else if (lock.locked) {
    // The exact price they joined on (the owner may have changed the fee since, and switched that plan off).
    // With no price on record (a coupon learner's next programme), it is the plan on sale for their tier.
    scholarshipPlan = lock.tier
      ? lock.price !== null
        ? (await coursePlans(payload, course.id, { includeInactive: true })).find((plan) => plan.kind === 'scholarship' && planTier(plan) === lock.tier && Number(plan.price) === lock.price)
        : planOfTier(lock.tier)
      : undefined
    if (hasCode) coupon = { code: normalizeCouponCode(typed) ?? String(typed).slice(0, 32), applied: false, message: 'You already have a locked rate for this programme, so no coupon is needed.', remaining: null, endsAt: null }
  } else if (open) {
    scholarshipPlan = planOfTier('current')
    if (hasCode) {
      const checked = await checkCoupon(payload, typed, userId, now)
      const code = normalizeCouponCode(typed) ?? String(typed).trim().slice(0, 32)
      // The coupon plan is the one at the coupon's own price.
      const couponPlan = checked.ok ? scholarshipPlans.find((plan) => planTier(plan) === 'coupon' && Number(plan.price) === checked.coupon.price) : undefined
      if (checked.ok && couponPlan) {
        scholarshipPlan = couponPlan
        coupon = { code: checked.coupon.code, applied: true, message: null, remaining: checked.coupon.remaining, endsAt: checked.coupon.endsAt }
      } else {
        coupon = { code, applied: false, message: checked.ok ? 'This price is not set up for this programme yet.' : checked.message, remaining: null, endsAt: null }
      }
    }
  } else if (hasCode) {
    coupon = { code: normalizeCouponCode(typed) ?? String(typed).trim().slice(0, 32), applied: false, message: 'Coupons only work while a scholarship window is open.', remaining: null, endsAt: null }
  }

  const scholarshipOn = Boolean(scholarshipPlan)
  const monthlyScholarship = scholarshipPlan?.price ?? planOfTier('current')?.price ?? course.price
  const monthlyCharge = scholarshipPlan ? breakdown(planCharge(scholarshipPlan)) : null
  const standardMonthlyPrice = standardPlan?.price ?? course.standardMonthlyPrice ?? null
  return {
    courseId: course.id,
    slug: course.slug,
    programme: course.title,
    school: school?.name ?? '',
    schoolSlug: school?.slug ?? '',
    price: monthlyScholarship,
    standardPrice,
    standardMonthlyPrice,
    effectivePrice: scholarshipOn ? monthlyScholarship : standardPrice,
    billing: scholarshipOn ? 'monthly' : 'once',
    scholarshipPlanId: scholarshipPlan?.id ?? null,
    tier: scholarshipPlan && planTier(scholarshipPlan) !== 'standard' ? (planTier(scholarshipPlan) as ScholarshipTier) : null,
    renewal: Boolean(renewal),
    monthlyCharge,
    standardCharge: breakdown(oneOffCharge(standardPrice)),
    standardMonthlyCharge: standardMonthlyPrice ? breakdown(standardPlan ? planCharge(standardPlan) : chargeFor(standardMonthlyPrice, { vat: true })) : null,
    coupon,
    startOptions: await loadStartOptions(payload, now),
    standardPlanId: standardPlan?.id ?? null,
    windowOpen: open,
    couponsEnabled: window.couponsEnabled === true,
    closesAt: open ? window.closesAt ?? null : null,
    priceLocked: (lock.locked || Boolean(renewal)) && scholarshipOn,
    priceLockReason: scholarshipOn ? (renewal ? 'restart' : lock.locked ? lock.reason : null) : null,
    priceLockEndsAt: lock.locked && !renewal && scholarshipOn ? lock.endsAt : null,
    cohortLabel: window.cohortLabel ?? '',
    durationMonths: course.durationMonths ?? 3,
    weeklyHours: course.weeklyHours ?? 8,
    requirements: (course.requirements ?? []).map((item) => item.requirement ?? '').filter(Boolean),
    objectives: (course.objectives ?? []).map((item) => item.objective ?? '').filter(Boolean),
    phoneFriendly: Boolean(course.phoneFriendly),
    phoneFriendlyAlternatives: course.phoneFriendly ? [] : await phoneFriendlyAlternatives(payload, course.id),
    certificatePrice: certificatePrice(),
    laptopsPerCohort: window.laptopsPerCohort ?? 2,
  }
}

export type { PlanTier }
export { COUPON_MESSAGES }
