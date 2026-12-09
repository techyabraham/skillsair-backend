import type { Payload } from 'payload'
import { AppError } from '../types/index.js'
import { assertCanStartPlan } from './subscription-guards.js'
import { getScholarshipWindow } from './pricing.js'
import { planCharge, planTier, type PlanTier } from './scholarship-tiers.js'
import { type Charge } from './charges.js'
import { reserveCoupon, releaseReservation, COUPON_MESSAGES, type Reservation } from './coupons.js'
import { resolveStart, startOptions, type ConfiguredStart, type StartOption } from './start-options.js'

/**
 * Everything the server decides about a monthly-plan checkout, in one place, so the two purchase
 * endpoints cannot drift apart:
 *
 *  1. may this learner start this plan? (tier rules; see subscription-guards.ts)
 *  2. the coupon: if this is the coupon plan and the learner has no locked rate, the code is
 *     required and one of the limited places is held for them
 *  3. which start they chose (only the options on offer are accepted)
 *  4. exactly what they are charged: price + VAT + Paystack fee
 *
 * Nothing the browser sends can change a price: it names a plan, a code and a start option.
 * If anything after this call fails, the caller must `rollbackCheckout` so a held coupon place
 * goes straight back.
 */
export interface CheckoutPlan {
  id: number
  name?: string
  price: number
  kind?: string | null
  scholarshipTier?: string | null
  isActive?: boolean | null
  course?: unknown
}

export interface PreparedCheckout {
  tier: PlanTier
  charge: Charge
  start: StartOption
  /** ISO time the programme opens; null when starting immediately. */
  startsAt: string | null
  /** Card payment for a later start: the first month is paid now and Paystack's renewals begin later. */
  deferredCard: boolean
  reservation: Reservation | null
  /** Stored on the order, so receipts and fulfilment never have to recompute a price. */
  metadata: Record<string, unknown>
}

export async function loadStartOptions(payload: Payload, now = Date.now()): Promise<StartOption[]> {
  const window = (await getScholarshipWindow(payload)) as { startOptions?: ConfiguredStart[] | null }
  return startOptions(window.startOptions, now)
}

export async function prepareSubscriptionCheckout(
  payload: Payload,
  input: { plan: CheckoutPlan; userId: number; billing: 'card' | 'manual'; couponCode?: unknown; startChoice?: string | null; now?: number },
): Promise<PreparedCheckout> {
  const now = input.now ?? Date.now()
  const access = await assertCanStartPlan(payload, input.plan, input.userId)

  const start = resolveStart(input.startChoice, await loadStartOptions(payload, now))
  if (!start) throw new AppError('VALIDATION_ERROR', 'That start date is not available. Choose one of the dates shown.')

  const tier = planTier(input.plan)
  const charge = planCharge({ price: input.plan.price, kind: input.plan.kind, scholarshipTier: input.plan.scholarshipTier })

  // The coupon plan is only for a learner with a valid code (their locked coupon rate is the other way in).
  let reservation: Reservation | null = null
  if (tier === 'coupon' && !access.viaLock) {
    if (input.couponCode === undefined || input.couponCode === null || input.couponCode === '') {
      throw new AppError('VALIDATION_ERROR', 'Enter your coupon code to use this price.')
    }
    reservation = await reserveCoupon(payload, { code: input.couponCode, userId: input.userId, planId: input.plan.id, planPrice: input.plan.price, now })
  }

  const deferredCard = input.billing === 'card' && start.startsAt !== null
  return {
    tier,
    charge,
    start,
    startsAt: start.startsAt,
    deferredCard,
    reservation,
    metadata: {
      price: charge.price,
      vat: charge.vat,
      vatRate: charge.vatRate,
      paystackFee: charge.fee,
      tier,
      startOption: start.id,
      ...(start.startsAt ? { startsAt: start.startsAt } : {}),
      ...(deferredCard ? { deferredCard: true } : {}),
      ...(reservation ? { couponId: reservation.couponId, couponCode: reservation.code, redemptionId: reservation.redemptionId } : {}),
    },
  }
}

/** Gives a held coupon place back when checkout fails after it was taken. Never throws. */
export async function rollbackCheckout(payload: Payload, prepared: PreparedCheckout | null | undefined): Promise<void> {
  if (!prepared?.reservation) return
  await releaseReservation(payload, prepared.reservation.redemptionId).catch(() => undefined)
}

export { COUPON_MESSAGES }
