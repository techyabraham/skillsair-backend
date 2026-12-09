/**
 * Sets up the scholarship plans for the current fee (run after the 20261209_120000_admin_set_fee
 * schema migration). You normally do not need this: saving "Scholarship window" in Studio does the
 * same thing. Use it to preview the change first, or to set things up without opening Studio.
 *
 * For every published, paid programme it makes sure there is:
 *   - one active `current` Access Scholarship plan at the fee (₦2,500 unless you changed it in
 *     Studio or pass --fee). A different fee creates a new Paystack plan and switches the old one
 *     off; learners who joined on it keep it.
 *   - the programme's scholarship `price` set to the fee, so nothing shows a stale figure.
 *   - while coupons are switched on in Studio, one active `coupon` plan per live coupon price.
 * The existing ₦2,000 plans are left exactly as they are, so every learner who joined before keeps
 * ₦2,000. Plans are created at Paystack at their final charge: price + 7.5% VAT + Paystack fee
 * (₦2,500 becomes ₦2,830).
 *
 * Optionally, with --code, it also creates one coupon (it is only usable once "Coupons are on" is
 * ticked in Studio → Scholarship window). There is no default coupon.
 *
 * It does NOT open the scholarship window and does NOT touch standard plans (run
 * `npm run paystack:plan-fees` for those).
 *
 * Safe to re-run: anything that already exists is reported and skipped.
 * Dry run by default; nothing changes without --execute. Needs PAYSTACK_SECRET_KEY to create plans.
 *
 * Usage:
 *   npm run seed:year-end-cohort                       (dry run, using the fee set in Studio)
 *   npm run seed:year-end-cohort -- --execute
 *   npm run seed:year-end-cohort -- --fee 3000 --execute          (also saves the new fee in Studio)
 *   npm run seed:year-end-cohort -- --code START2000 --coupon-price 2000 --places 100 --ends 2026-12-31T23:59:00+01:00 --execute
 */
import { loadEnv } from 'payload/node'
import { getPayload } from 'payload'
import { normalizeCouponCode } from '../lib/coupons.js'
import { areCouponsEnabled, getScholarshipFee, getScholarshipWindow, isValidScholarshipFee, MAX_SCHOLARSHIP_FEE, MIN_SCHOLARSHIP_FEE, windowIsOpen } from '../lib/pricing.js'
import { syncScholarshipPlans } from '../lib/scholarship-plans.js'

const argument = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : undefined
}

async function run(): Promise<void> {
  const execute = process.argv.includes('--execute')
  const feeArgument = argument('fee')
  const requestedFee = feeArgument === undefined ? undefined : Number(feeArgument)
  if (requestedFee !== undefined && !isValidScholarshipFee(requestedFee)) {
    throw new Error(`--fee must be a whole number of naira between ${MIN_SCHOLARSHIP_FEE} and ${MAX_SCHOLARSHIP_FEE}`)
  }
  const rawCode = argument('code')
  const code = rawCode === undefined ? null : normalizeCouponCode(rawCode)
  if (rawCode !== undefined && !code) throw new Error('--code must be 4–32 letters, numbers, dashes or underscores')
  const places = Number(argument('places') ?? '100')
  const ends = new Date(argument('ends') ?? '2026-12-31T23:59:00+01:00')
  const couponPrice = Number(argument('coupon-price') ?? '2000')
  if (code) {
    if (!Number.isInteger(places) || places < 1) throw new Error('--places must be a whole number of at least 1')
    if (!Number.isFinite(ends.getTime()) || ends.getTime() <= Date.now()) throw new Error('--ends must be a date in the future')
    if (!isValidScholarshipFee(couponPrice)) throw new Error(`--coupon-price must be a whole number of naira between ${MIN_SCHOLARSHIP_FEE} and ${MAX_SCHOLARSHIP_FEE}`)
  }

  await loadEnv()
  const { default: config } = await import('../../payload.config.js')
  const payload = await getPayload({ config })

  // The coupon first, so the plan sync below sees it. Saving it does not sync by itself here.
  let couponReport = '(no coupon requested; pass --code to create one)'
  if (code) {
    const existing = await payload.find({ collection: 'scholarship-coupons', where: { code: { equals: code } }, limit: 1, depth: 0, overrideAccess: true })
    if (existing.docs[0]) {
      couponReport = `coupon ${code} already exists (leaving it unchanged)`
    } else if (!execute) {
      couponReport = `would create coupon ${code}: ₦${couponPrice} a month, ${places} places, valid now until ${ends.toISOString()}`
    } else {
      await payload.create({
        collection: 'scholarship-coupons',
        data: { code, label: 'Scholarship coupon', price: couponPrice, isActive: true, startsAt: new Date().toISOString(), endsAt: ends.toISOString(), maxRedemptions: places },
        overrideAccess: true,
        context: { skipPlanSync: true },
      })
      couponReport = `created coupon ${code}: ₦${couponPrice} a month, ${places} places, valid now until ${ends.toISOString()}`
    }
  }

  const fee = requestedFee ?? (await getScholarshipFee(payload))
  const result = await syncScholarshipPlans(payload, { execute, fee })
  // Save the new fee in Studio only after every plan exists, so a failure leaves nothing half done.
  if (execute && requestedFee !== undefined && result.failed === 0) {
    await payload.updateGlobal({ slug: 'scholarship-window', data: { scholarshipPrice: requestedFee } as never, overrideAccess: true, context: { skipPlanSync: true } })
  }

  const window = await getScholarshipWindow(payload)
  const windowOpen = windowIsOpen(window)
  console.log(execute ? 'EXECUTED.' : 'DRY RUN: nothing changed. Re-run with --execute to apply.')
  console.log(`\nFee: ₦${fee.toLocaleString('en-NG')} a month${requestedFee !== undefined ? ' (from --fee)' : ' (set in Studio → Scholarship window)'}`)
  console.log(`\nPlans\n${result.report.map((row) => `  - ${row}`).join('\n') || '  (no published programmes)'}`)
  console.log(`\nCoupon\n  - ${couponReport}`)
  console.log(`\nCoupons are ${(await areCouponsEnabled(payload)) ? 'ON' : 'OFF'} (tick or untick "Coupons are on" in Studio → Scholarship window).`)
  console.log(`Scholarship window: ${windowOpen ? `OPEN until ${window.closesAt ?? 'no end date set'}` : `CLOSED${window.closesAt ? ` (its end date was ${window.closesAt})` : ''}`}. Open it, and set the start dates, in Studio → Scholarship window when you are ready to launch.`)
  if (result.failed) console.log(`\nFailed: ${result.failed}`)
  process.exit(result.failed ? 1 : 0)
}

void run()
