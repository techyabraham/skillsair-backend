import type { Payload, PayloadRequest } from 'payload'
import { createPlan } from './paystack.js'
import { planCharge } from './scholarship-tiers.js'
import { areCouponsEnabled, getScholarshipFee } from './pricing.js'
import { logger } from './logger.js'

/**
 * Keeps each programme's scholarship plans in step with what the owner set in Studio.
 *
 * Paystack plans have a fixed amount, so a price is a plan. Saving a new fee (Scholarship window)
 * or a coupon (Scholarship coupons) calls this, and for every published, paid programme it makes
 * sure there is:
 *   - exactly one active `current` plan, at the fee. If the fee changed, a new Paystack plan is
 *     created and the old plan is switched off. The old plan is not deleted: everyone who joined on
 *     it keeps it (their subscription, their renewals and their locked rate all point at it);
 *   - while coupons are on, an active `coupon` plan for the price of every live coupon.
 * It also sets the programme's own scholarship price to the fee, so nothing shows a stale figure.
 *
 * Safe to run any number of times: anything that already exists is left alone and no Paystack call
 * is made. With `execute: false` it only reports what it would do.
 */
export interface SyncOptions {
  execute: boolean
  /** The fee to sync to. Defaults to the one set in Studio. */
  fee?: number
  /** Whether coupon plans are wanted. Defaults to the master switch in Studio. */
  couponsEnabled?: boolean
  /** Pass the request of the Studio save, so every write here is part of the same database transaction: if anything fails, the save is rolled back too. */
  req?: PayloadRequest
  now?: number
}

export interface SyncResult {
  report: string[]
  created: number
  deactivated: number
  failed: number
}

interface CourseRow { id: number; title: string; price: number }
interface PlanRow { id: number; price: number; paystackPlanCode?: string | null }

const naira = (value: number) => `₦${value.toLocaleString('en-NG', { maximumFractionDigits: 2 })}`

async function activeTierPlans(payload: Payload, courseId: number, tier: 'current' | 'coupon', req?: PayloadRequest): Promise<PlanRow[]> {
  const result = await payload.find({
    collection: 'plans',
    where: { and: [{ course: { equals: courseId } }, { interval: { equals: 'monthly' } }, { kind: { equals: 'scholarship' } }, { scholarshipTier: { equals: tier } }, { isActive: { equals: true } }] },
    limit: 50,
    depth: 0,
    overrideAccess: true,
    req,
  })
  return result.docs as unknown as PlanRow[]
}

/** Creates the Paystack plan at the learner's exact monthly charge, then the plan the site sells. */
async function createTierPlan(payload: Payload, course: CourseRow, tier: 'current' | 'coupon', price: number, retire: PlanRow[], req?: PayloadRequest): Promise<string> {
  const charge = planCharge({ price, kind: 'scholarship', scholarshipTier: tier })
  const name = `${course.title}: Access Scholarship${tier === 'coupon' ? ' (coupon)' : ''} ${naira(price)} (monthly)`
  const code = await createPlan(name, charge.total, 'monthly')
  // Switch the old plan off before the new one goes live: a programme has one active plan per tier.
  for (const old of retire) await payload.update({ collection: 'plans', id: old.id, data: { isActive: false }, overrideAccess: true, req })
  await payload.create({
    collection: 'plans',
    data: { name, course: course.id, price, interval: 'monthly', kind: 'scholarship', scholarshipTier: tier, paystackPlanCode: code, isActive: true },
    overrideAccess: true,
    req,
  })
  return `${naira(price)}/month → Paystack charge ${naira(charge.total)} (VAT ${naira(charge.vat)}, fee ${naira(charge.fee)}, ${code})`
}

export async function syncScholarshipPlans(payload: Payload, options: SyncOptions): Promise<SyncResult> {
  const now = options.now ?? Date.now()
  const req = options.req
  const fee = options.fee ?? (await getScholarshipFee(payload))
  const wantCoupons = options.couponsEnabled ?? (await areCouponsEnabled(payload))
  const report: string[] = []
  const result: SyncResult = { report, created: 0, deactivated: 0, failed: 0 }

  const courses = (await payload.find({
    collection: 'courses',
    where: { and: [{ status: { equals: 'published' } }, { price: { greater_than: 0 } }] },
    limit: 1000,
    depth: 0,
    overrideAccess: true,
    req,
  })).docs as unknown as CourseRow[]

  // Coupon prices that are live now (switched on, not ended). One plan per distinct price.
  const coupons = (await payload.find({
    collection: 'scholarship-coupons',
    where: { and: [{ isActive: { equals: true } }, { endsAt: { greater_than: new Date(now).toISOString() } }] },
    limit: 200,
    depth: 0,
    overrideAccess: true,
    req,
  })).docs as unknown as Array<{ price?: number | null }>
  const couponPrices = !wantCoupons ? [] : [...new Set(coupons.map((coupon) => Number(coupon.price)).filter((value) => Number.isFinite(value) && value > 0))].sort((a, b) => a - b)

  for (const course of courses) {
    try {
      // 1. the current plan, at the fee
      const current = await activeTierPlans(payload, course.id, 'current', req)
      if (current.some((plan) => Number(plan.price) === fee)) {
        report.push(`${course.title}: current plan already at ${naira(fee)}`)
      } else if (!options.execute) {
        const charge = planCharge({ price: fee, kind: 'scholarship', scholarshipTier: 'current' })
        report.push(`${course.title}: would create current plan ${naira(fee)}/month → Paystack charge ${naira(charge.total)}${current.length ? `, and switch off the ${current.map((plan) => naira(Number(plan.price))).join(', ')} plan` : ''}`)
      } else {
        const detail = await createTierPlan(payload, course, 'current', fee, current, req)
        result.created++
        result.deactivated += current.length
        report.push(`${course.title}: created current plan ${detail}${current.length ? `; switched off the ${current.map((plan) => naira(Number(plan.price))).join(', ')} plan (learners on it keep it)` : ''}`)
      }
      if (Number(course.price) !== fee) {
        if (options.execute) await payload.update({ collection: 'courses', id: course.id, data: { price: fee }, overrideAccess: true, req })
        report.push(`${course.title}: scholarship price ${naira(Number(course.price))} → ${naira(fee)}`)
      }

      // 2. a coupon plan for each live coupon price
      if (couponPrices.length) {
        const couponPlans = await activeTierPlans(payload, course.id, 'coupon', req)
        for (const price of couponPrices) {
          if (couponPlans.some((plan) => Number(plan.price) === price)) continue
          if (!options.execute) {
            report.push(`${course.title}: would create coupon plan ${naira(price)}/month`)
          } else {
            const detail = await createTierPlan(payload, course, 'coupon', price, [], req)
            result.created++
            report.push(`${course.title}: created coupon plan ${detail}`)
          }
        }
      }
    } catch (err) {
      result.failed++
      const message = err instanceof Error ? err.message : String(err)
      report.push(`${course.title}: FAILED (${message})`)
      logger.error({ err, courseId: course.id }, 'scholarship_plan_sync_failed')
    }
  }
  return result
}

/** Throws one clear error if anything failed, so a Studio save that could not set the price up does not pretend it did. */
export function assertSynced(result: SyncResult): void {
  if (!result.failed) return
  const lines = result.report.filter((line) => line.includes('FAILED')).join('; ')
  throw new Error(`The price could not be set up for every programme, so nothing was saved. ${lines}`)
}
