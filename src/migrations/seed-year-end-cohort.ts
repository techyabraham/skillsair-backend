/**
 * Sets up the year-end cohort (run after the 20261202_090000_year_end_cohort schema migration).
 *
 * For every published, paid programme:
 *   - an active `current` Access Scholarship plan at ₦3,000 a month (new learners, window open)
 *   - an active `coupon` Access Scholarship plan at ₦2,500 a month (only reachable with a valid code)
 *   - the programme's scholarship `price` raised to ₦3,000, so nothing shows the old figure
 * and one coupon:
 *   - code START2500, 100 places, valid from now until 31 December 2026 23:59 (Lagos time)
 *
 * The existing ₦2,000 plans are left exactly as they are (the migration marked them `legacy`), so
 * every learner who joined before keeps ₦2,000. Both new plans are created at Paystack at their
 * final charge: price + 7.5% VAT + Paystack fee (₦3,376 and ₦2,830).
 *
 * It does NOT open the scholarship window and does NOT touch standard plans (run
 * `npm run paystack:plan-fees` for those). Open the window and set the start dates in Studio →
 * Scholarship window when you are ready to launch.
 *
 * Safe to re-run: anything that already exists is reported and skipped.
 * Dry run by default; nothing is created without --execute. Needs PAYSTACK_SECRET_KEY to create plans.
 *
 * Usage:
 *   npm run seed:year-end-cohort [-- --execute] [--code START2500] [--places 100] [--ends 2026-12-31T23:59:00+01:00]
 */
import { loadEnv } from 'payload/node'
import { getPayload } from 'payload'
import type { Payload } from 'payload'
import { createPlan } from '../lib/paystack.js'
import { planCharge } from '../lib/scholarship-tiers.js'
import { normalizeCouponCode } from '../lib/coupons.js'
import { getScholarshipWindow, windowIsOpen } from '../lib/pricing.js'

const CURRENT_PRICE = 3000
const COUPON_PRICE = 2500

const argument = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback
}

interface CourseRow {
  id: number
  title: string
  price: number
}

interface PlanRow {
  id: number
  kind?: string | null
  scholarshipTier?: string | null
  paystackPlanCode?: string | null
  price: number
}

async function ensureTierPlan(payload: Payload, course: CourseRow, tier: 'current' | 'coupon', price: number, execute: boolean, report: string[]): Promise<boolean> {
  const label = tier === 'current' ? 'Access Scholarship' : 'Access Scholarship (coupon)'
  const name = `${course.title}: ${label} ₦${price.toLocaleString('en-NG')} (monthly)`
  const existing = await payload.find({
    collection: 'plans',
    where: { and: [{ course: { equals: course.id } }, { interval: { equals: 'monthly' } }, { kind: { equals: 'scholarship' } }, { scholarshipTier: { equals: tier } }, { isActive: { equals: true } }] },
    limit: 5,
    depth: 0,
    overrideAccess: true,
  })
  const found = (existing.docs as unknown as PlanRow[])[0]
  const charge = planCharge({ price, kind: 'scholarship', scholarshipTier: tier })
  if (found) {
    report.push(`${course.title}: ${tier} plan already exists (₦${found.price}/month, ${found.paystackPlanCode ?? 'no Paystack code'})`)
    return false
  }
  if (!execute) {
    report.push(`${course.title}: would create ${tier} plan ₦${price}/month → Paystack charge ₦${charge.total} (VAT ₦${charge.vat}, fee ₦${charge.fee})`)
    return false
  }
  if (!process.env.PAYSTACK_SECRET_KEY) {
    report.push(`${course.title}: SKIPPED ${tier} plan (PAYSTACK_SECRET_KEY not set)`)
    return false
  }
  const code = await createPlan(name, charge.total, 'monthly')
  await payload.create({
    collection: 'plans',
    data: { name, course: course.id, price, interval: 'monthly', kind: 'scholarship', scholarshipTier: tier, paystackPlanCode: code, isActive: true },
    overrideAccess: true,
  })
  report.push(`${course.title}: created ${tier} plan ₦${price}/month → Paystack charge ₦${charge.total} (${code})`)
  return true
}

async function run(): Promise<void> {
  const execute = process.argv.includes('--execute')
  const code = normalizeCouponCode(argument('code', 'START2500'))
  const places = Number(argument('places', '100'))
  const ends = new Date(argument('ends', '2026-12-31T23:59:00+01:00'))
  if (!code) throw new Error('--code must be 4–32 letters, numbers, dashes or underscores')
  if (!Number.isInteger(places) || places < 1) throw new Error('--places must be a whole number of at least 1')
  if (!Number.isFinite(ends.getTime()) || ends.getTime() <= Date.now()) throw new Error('--ends must be a date in the future')

  await loadEnv()
  const { default: config } = await import('../../payload.config.js')
  const payload = await getPayload({ config })

  const courses = (await payload.find({ collection: 'courses', where: { and: [{ status: { equals: 'published' } }, { price: { greater_than: 0 } }] }, limit: 1000, depth: 0, overrideAccess: true })).docs as unknown as CourseRow[]

  const plans: string[] = []
  const prices: string[] = []
  let failed = 0
  for (const course of courses) {
    try {
      await ensureTierPlan(payload, course, 'current', CURRENT_PRICE, execute, plans)
      await ensureTierPlan(payload, course, 'coupon', COUPON_PRICE, execute, plans)
      if (Number(course.price) !== CURRENT_PRICE) {
        if (execute) await payload.update({ collection: 'courses', id: course.id, data: { price: CURRENT_PRICE }, overrideAccess: true })
        prices.push(`${course.title}: scholarship price ₦${course.price} → ₦${CURRENT_PRICE}`)
      }
    } catch (err) {
      failed++
      plans.push(`${course.title}: FAILED (${err instanceof Error ? err.message : String(err)})`)
    }
  }

  // The coupon.
  let couponReport: string
  const existingCoupon = await payload.find({ collection: 'scholarship-coupons', where: { code: { equals: code } }, limit: 1, depth: 0, overrideAccess: true })
  if (existingCoupon.docs[0]) {
    couponReport = `coupon ${code} already exists (leaving it unchanged)`
  } else if (!execute) {
    couponReport = `would create coupon ${code}: ${places} places, valid now until ${ends.toISOString()}`
  } else {
    await payload.create({ collection: 'scholarship-coupons', data: { code, label: 'End-of-year coupon', isActive: true, startsAt: new Date().toISOString(), endsAt: ends.toISOString(), maxRedemptions: places }, overrideAccess: true })
    couponReport = `created coupon ${code}: ${places} places, valid now until ${ends.toISOString()}`
  }

  const window = await getScholarshipWindow(payload)
  const windowOpen = windowIsOpen(window)

  console.log(execute ? 'EXECUTED.' : 'DRY RUN: nothing changed. Re-run with --execute to apply.')
  console.log(`\nPlans (${courses.length} programmes)\n${plans.map((row) => `  - ${row}`).join('\n') || '  (none)'}`)
  console.log(`\nScholarship price on the programme\n${prices.map((row) => `  - ${row}`).join('\n') || '  (already ₦3,000)'}`)
  console.log(`\nCoupon\n  - ${couponReport}`)
  console.log(`\nScholarship window: ${windowOpen ? `OPEN until ${window.closesAt ?? 'no end date set'}` : `CLOSED${window.closesAt ? ` (its end date was ${window.closesAt})` : ''}`}. Open it, and set the start dates, in Studio → Scholarship window when you are ready to launch.`)
  if (failed) console.log(`\nFailed: ${failed}`)
  process.exit(failed ? 1 : 0)
}

void run()
