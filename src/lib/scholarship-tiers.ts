import { chargeFor, type Charge } from './charges.js'

/**
 * The Access Scholarship comes in three monthly prices. Which one a learner can start is decided
 * on the server, never by the browser:
 *
 *   legacy   ₦2,000  Learners who joined before the year-end cohort keep it, for as long as the
 *                    price-lock rules say (restart, or next programme within the lock days).
 *                    Never sold to anyone else. No VAT: it is the rate they were promised.
 *   current  ₦3,000  New learners while a scholarship window is open (VAT applies).
 *   coupon   ₦2,500  Only with a valid year-end coupon, capped at its redemption limit (VAT applies).
 *
 * A scholarship plan with no tier set is treated as `legacy`, so a plan that is missing its tier
 * can never accidentally be sold to new learners at the old price.
 */
export type ScholarshipTier = 'legacy' | 'current' | 'coupon'
export type PlanTier = ScholarshipTier | 'standard'

export interface TierPlan {
  kind?: string | null
  scholarshipTier?: string | null
}

export function planTier(plan: TierPlan): PlanTier {
  if (plan.kind !== 'scholarship') return 'standard'
  return plan.scholarshipTier === 'current' || plan.scholarshipTier === 'coupon' ? plan.scholarshipTier : 'legacy'
}

/** Every enrolment carries VAT except the grandfathered ₦2,000 legacy rate. */
export function planChargesVat(plan: TierPlan): boolean {
  return planTier(plan) !== 'legacy'
}

/** What the learner is charged each month on this plan (the same number Paystack's plan must hold). */
export function planCharge(plan: TierPlan & { price: number }): Charge {
  return chargeFor(plan.price, { vat: planChargesVat(plan) })
}

/** One-off programme payment: the standard fee, with VAT. */
export function oneOffCharge(price: number): Charge {
  return chargeFor(price, { vat: true })
}

/** The scholarship price a new learner pays per month before VAT and the Paystack fee. Used only where no plan is known (a fallback for messages). */
export const CURRENT_SCHOLARSHIP_PRICE = 3000
