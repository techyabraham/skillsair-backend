/**
 * Moves each active Paystack plan to what the learner is charged: the price, plus 7.5% VAT where it
 * applies, plus the Paystack fee (see planCharge in scholarship-tiers.ts). The ₦2,000 legacy plan is
 * already at ₦2,031 and is left exactly as it is; standard plans gain VAT; the new ₦3,000 and
 * ₦2,500 plans are created at their final amounts by seed:year-end-cohort.
 * Until a plan is updated, card checkout for it stops with "Paystack plan does not match".
 * Existing card subscribers keep the amount they signed up for (Paystack is told not to change them).
 *
 * Dry run by default; nothing changes at Paystack without --execute. Needs PAYSTACK_SECRET_KEY
 * (the live key in production).
 *
 * Usage:
 *   npm run paystack:plan-fees [-- --execute]
 */
import { loadEnv } from 'payload/node'
import { getPayload } from 'payload'
import { getPlan, updatePlanAmount } from '../lib/paystack.js'
import { planCharge } from '../lib/scholarship-tiers.js'

interface PlanRow {
  id: number
  name: string
  price: number
  kind?: string | null
  scholarshipTier?: string | null
  paystackPlanCode?: string | null
}

async function run(): Promise<void> {
  const execute = process.argv.includes('--execute')
  await loadEnv()
  if (!process.env.PAYSTACK_SECRET_KEY) {
    console.error('PAYSTACK_SECRET_KEY is not set.')
    process.exit(1)
  }
  const { default: config } = await import('../../payload.config.js')
  const payload = await getPayload({ config })
  const result = await payload.find({ collection: 'plans', where: { isActive: { equals: true } }, limit: 1000, depth: 0, overrideAccess: true })

  const rows: string[] = []
  let failed = 0
  for (const plan of result.docs as unknown as PlanRow[]) {
    if (!plan.paystackPlanCode) {
      rows.push(`${plan.name}: no Paystack plan code (skipped)`)
      continue
    }
    const target = planCharge({ price: Number(plan.price), kind: plan.kind, scholarshipTier: plan.scholarshipTier }).total
    try {
      const current = await getPlan(plan.paystackPlanCode)
      const currentNgn = current.amount / 100
      if (currentNgn === target) {
        rows.push(`${plan.name}: already ₦${target} (${plan.paystackPlanCode})`)
        continue
      }
      if (!execute) {
        rows.push(`${plan.name}: would change ₦${currentNgn} → ₦${target} (${plan.paystackPlanCode})`)
        continue
      }
      await updatePlanAmount(plan.paystackPlanCode, target)
      rows.push(`${plan.name}: changed ₦${currentNgn} → ₦${target} (${plan.paystackPlanCode})`)
    } catch (err) {
      failed++
      rows.push(`${plan.name}: FAILED (${err instanceof Error ? err.message : String(err)})`)
    }
  }

  console.log(execute ? 'EXECUTED: Paystack plans updated.' : 'DRY RUN: nothing changed. Re-run with --execute to apply.')
  console.log(`\nActive plans (${rows.length})\n${rows.map((row) => `  - ${row}`).join('\n') || '  (none)'}`)
  if (failed) console.log(`\nFailed: ${failed}`)
  process.exit(failed ? 1 : 0)
}

void run()
