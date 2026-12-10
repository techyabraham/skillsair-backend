import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chargeFor, NIGERIAN_VAT_RATE, vatIsOn, vatOn, vatRate } from './charges.js'
import { PAYSTACK_FEE, paystackFee, withPaystackFee } from './billing.js'

/**
 * With VAT switched on (VAT_RATE=0.075), the owner's pricing for the year-end cohort, all per month and all before the Paystack fee
 * that is passed on to the learner:
 *   ₦2,000 legacy (existing learners)  no VAT      → ₦2,031 (unchanged from today)
 *   ₦3,000 new cohort                  +7.5% VAT   → ₦3,376
 *   ₦2,500 year-end coupon             +7.5% VAT   → ₦2,830
 */
test('existing learners pay exactly what they always have: ₦2,000 + ₦31 Paystack fee, no VAT', () => {
  const legacy = chargeFor(2000, { vat: false })
  assert.equal(legacy.vat, 0)
  assert.equal(legacy.fee, 31)
  assert.equal(legacy.total, 2031)
  assert.equal(legacy.totalKobo, 203_100)
  // Identical to the function every existing checkout and Paystack plan was built with.
  assert.equal(legacy.total, withPaystackFee(2000))
})

test('the new cohort: ₦3,000 + 7.5% VAT, with the Paystack fee on top of that', () => {
  const current = chargeFor(3000, { vat: true, rate: NIGERIAN_VAT_RATE })
  assert.equal(current.vat, 225)
  assert.equal(current.fee, 151)
  assert.equal(current.total, 3376)
})

test('the year-end coupon: ₦2,500 + 7.5% VAT (₦187.50), with the Paystack fee on top of that', () => {
  const coupon = chargeFor(2500, { vat: true, rate: NIGERIAN_VAT_RATE })
  assert.equal(coupon.vat, 187.5)
  assert.equal(coupon.fee, 142.5)
  assert.equal(coupon.total, 2830)
  assert.equal(coupon.totalKobo, 283_000)
})

test('standard fees also carry VAT: ₦40,000 a month and ₦100,000 once', () => {
  assert.equal(chargeFor(40_000, { vat: true, rate: NIGERIAN_VAT_RATE }).vat, 3000)
  assert.equal(chargeFor(40_000, { vat: true, rate: NIGERIAN_VAT_RATE }).total, 43_757)
  assert.equal(chargeFor(100_000, { vat: true, rate: NIGERIAN_VAT_RATE }).vat, 7500)
  assert.equal(chargeFor(100_000, { vat: true, rate: NIGERIAN_VAT_RATE }).total, 109_239)
})

test('a zero or negative price charges nothing', () => {
  for (const price of [0, -5, Number.NaN]) assert.deepEqual(chargeFor(price, { vat: true }), { price: 0, vat: 0, vatRate: 0, fee: 0, total: 0, totalKobo: 0 })
})

test('VAT is worked out in kobo and rounds to the nearest kobo', () => {
  assert.equal(vatOn(2500, 0.075), 187.5)
  assert.equal(vatOn(3000, 0.075), 225)
  assert.equal(vatOn(1999, 0.075), 149.93) // 149.925 → nearest kobo
  assert.equal(vatOn(2000, 0), 0)
})

test('VAT is off unless VAT_RATE is set; junk also means off', () => {
  const original = process.env.VAT_RATE
  try {
    delete process.env.VAT_RATE
    assert.equal(vatRate(), 0)
    assert.equal(vatIsOn(), false)
    // With VAT off, a "VAT" plan costs exactly the price plus the Paystack fee.
    assert.deepEqual(chargeFor(3000, { vat: true }), chargeFor(3000, { vat: false }))
    assert.equal(chargeFor(3000, { vat: true }).total, withPaystackFee(3000))
    process.env.VAT_RATE = '0.075'
    assert.equal(vatRate(), 0.075)
    assert.equal(vatIsOn(), true)
    assert.equal(chargeFor(3000, { vat: true }).vat, 225)
    process.env.VAT_RATE = '0'
    assert.equal(vatRate(), 0)
    for (const junk of ['abc', '-1', '7.5', '']) {
      process.env.VAT_RATE = junk
      assert.equal(vatRate(), 0, `VAT_RATE=${JSON.stringify(junk)}`)
    }
  } finally {
    if (original === undefined) delete process.env.VAT_RATE
    else process.env.VAT_RATE = original
  }
})

/**
 * Independent check, using no code from the app: for every net amount SkillsAir must receive,
 * search for the smallest whole-naira charge from which Paystack's real fee schedule still
 * leaves that net. Works in half-kobo so there is no floating point at all.
 *   fee = 1.5% of the charge, plus ₦100 once the charge is ₦2,500 or more, capped at ₦2,000.
 */
function smallestChargeKobo(netKobo: number): number {
  const need = 2 * netKobo
  for (let naira = Math.max(1, Math.floor(netKobo / 100)); ; naira++) {
    const fee2 = Math.min(3 * naira + (naira >= PAYSTACK_FEE.flatFrom ? 2 * PAYSTACK_FEE.flat * 100 : 0), 2 * PAYSTACK_FEE.cap * 100)
    if (200 * naira - fee2 >= need) return naira * 100
  }
}

test('the charge is the smallest amount that leaves SkillsAir whole (checked independently, many prices)', () => {
  const prices: number[] = []
  for (let p = 100; p <= 6000; p++) prices.push(p) // every naira across the ₦2,500 fee step
  for (let p = 6000; p <= 120_000; p += 37) prices.push(p)
  prices.push(2000, 2500, 3000, 40_000, 100_000)
  for (const vat of [false, true]) {
    for (const price of prices) {
      const charge = chargeFor(price, { vat })
      const netKobo = Math.round(price * 100) + Math.round(charge.vat * 100)
      const net = netKobo / 100
      // Below the fee cap, the charge is exactly the independently found minimum.
      if (charge.fee < PAYSTACK_FEE.cap) {
        assert.equal(charge.totalKobo, smallestChargeKobo(netKobo), `price ${price} vat ${vat}`)
        assert.equal(charge.totalKobo % 100, 0, `whole naira: price ${price} vat ${vat}`)
      } else {
        assert.equal(charge.fee, PAYSTACK_FEE.cap)
        assert.equal(charge.total, net + PAYSTACK_FEE.cap)
      }
      assert.ok(charge.total >= net, `never charges less than price + VAT: ${price}`)
      assert.equal(charge.price, price)
      assert.equal(Math.round((net + charge.fee) * 100), charge.totalKobo)
    }
  }
})

test('the legacy path equals the old fee function for every whole-naira price (no existing plan can drift)', () => {
  for (let price = 1; price <= 150_000; price += 13) {
    assert.equal(chargeFor(price, { vat: false }).total, withPaystackFee(price), `price ${price}`)
  }
  for (const price of [2000, 40_000, 100_000]) assert.equal(chargeFor(price, { vat: false }).total, withPaystackFee(price))
})

/** The fee function exactly as it was before it was made exact (floating-point division). */
function originalFloatFee(price: number): number {
  if (!(price > 0)) return 0
  const gross = (flat: number) => Math.ceil((price + flat) / (1 - PAYSTACK_FEE.percent))
  let total = gross(0)
  if (total >= PAYSTACK_FEE.flatFrom) total = gross(PAYSTACK_FEE.flat)
  return Math.min(total - price, PAYSTACK_FEE.cap)
}

test('making the fee exact changed nothing for any whole-naira price up to ₦300,000', () => {
  for (let price = 1; price <= 300_000; price++) {
    assert.equal(paystackFee(price), originalFloatFee(price), `price ${price}`)
  }
})
