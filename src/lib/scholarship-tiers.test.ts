import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planCharge, planChargesVat, planTier, oneOffCharge } from './scholarship-tiers.js'
import { lockedRate, lockedTier, resolvePriceLock, type LockSubscription } from './price-lock.js'
import { IMMEDIATE, lagosMidnight, resolveStart, startOptions } from './start-options.js'

let t_restore: () => void = () => {}
const day = 86_400_000
const now = Date.parse('2026-12-02T12:00:00Z')

test('tiers: an untiered scholarship plan is legacy (fails closed), standard plans have no tier', () => {
  assert.equal(planTier({ kind: 'scholarship' }), 'legacy')
  assert.equal(planTier({ kind: 'scholarship', scholarshipTier: 'junk' }), 'legacy')
  assert.equal(planTier({ kind: 'scholarship', scholarshipTier: 'current' }), 'current')
  assert.equal(planTier({ kind: 'scholarship', scholarshipTier: 'coupon' }), 'coupon')
  assert.equal(planTier({ kind: 'standard' }), 'standard')
  assert.equal(planTier({ kind: null }), 'standard')
})

test('with VAT off (the default), every plan charges its price plus the Paystack fee only', () => {
  const original = process.env.VAT_RATE
  delete process.env.VAT_RATE
  try {
    assert.equal(planCharge({ kind: 'scholarship', scholarshipTier: 'legacy', price: 2000 }).total, 2031)
    assert.equal(planCharge({ kind: 'scholarship', scholarshipTier: 'current', price: 3000 }).total, 3148)
    assert.equal(planCharge({ kind: 'scholarship', scholarshipTier: 'coupon', price: 2500 }).vat, 0)
    assert.equal(oneOffCharge(100_000).vat, 0)
  } finally {
    if (original === undefined) delete process.env.VAT_RATE
    else process.env.VAT_RATE = original
  }
})

test('with VAT_RATE=0.075, only the legacy plan is free of VAT, and its charge is the unchanged ₦2,031', () => {
  const original = process.env.VAT_RATE
  process.env.VAT_RATE = '0.075'
  t_restore = () => { if (original === undefined) delete process.env.VAT_RATE; else process.env.VAT_RATE = original }
  assert.equal(planChargesVat({ kind: 'scholarship', scholarshipTier: 'legacy' }), false)
  assert.equal(planChargesVat({ kind: 'scholarship' }), false)
  for (const plan of [{ kind: 'scholarship', scholarshipTier: 'current' }, { kind: 'scholarship', scholarshipTier: 'coupon' }, { kind: 'standard' }]) assert.equal(planChargesVat(plan), true)
  assert.equal(planCharge({ kind: 'scholarship', scholarshipTier: 'legacy', price: 2000 }).total, 2031)
  assert.equal(planCharge({ kind: 'scholarship', scholarshipTier: 'current', price: 3000 }).total, 3376)
  assert.equal(planCharge({ kind: 'scholarship', scholarshipTier: 'coupon', price: 2500 }).total, 2830)
  assert.equal(oneOffCharge(100_000).total, 109_239)
  t_restore()
})

const PRICES = { legacy: 2000, current: 2500, coupon: 2000 } as const
const sub = (course: number, tier?: LockSubscription['tier'], price?: number): LockSubscription => ({ course, priceLocked: true, tier, price: price ?? PRICES[tier ?? 'legacy'] })

test('existing learners (no tier recorded) keep the ₦2,000 legacy tier on restart and next programme', () => {
  const restart = resolvePriceLock(5, [sub(5)], [{ course: 5, status: 'active' }], now)
  assert.equal(lockedTier(restart, 5, [sub(5)]), 'legacy')
  const finished = [{ course: 5, status: 'completed', completedAt: new Date(now - day).toISOString() }]
  const next = resolvePriceLock(6, [sub(5)], finished, now)
  assert.equal(next.reason, 'next_programme')
  assert.equal(lockedTier(next, 6, [sub(5)]), 'legacy')
})

test('a ₦3,000 learner keeps ₦3,000; a coupon learner keeps ₦2,500 on restart but the next programme is ₦3,000', () => {
  const current = [sub(5, 'current')]
  assert.equal(lockedTier(resolvePriceLock(5, current, [{ course: 5, status: 'active' }], now), 5, current), 'current')
  const coupon = [sub(5, 'coupon')]
  assert.equal(lockedTier(resolvePriceLock(5, coupon, [{ course: 5, status: 'active' }], now), 5, coupon), 'coupon')
  const finished = [{ course: 5, status: 'completed', completedAt: new Date(now - day).toISOString() }]
  assert.equal(lockedTier(resolvePriceLock(6, coupon, finished, now), 6, coupon), 'current')
})

test('with several locked subscriptions the learner keeps the cheapest tier they joined on', () => {
  const subs = [sub(5, 'current'), sub(5, 'legacy')]
  assert.equal(lockedTier(resolvePriceLock(5, subs, [{ course: 5, status: 'active' }], now), 5, subs), 'legacy')
})

test('a learner locked at an older fee keeps that exact price, even after the fee changes', () => {
  const subs = [sub(5, 'current', 2500)]
  const lock = resolvePriceLock(5, subs, [{ course: 5, status: 'active' }], now)
  assert.deepEqual(lockedRate(lock, 5, subs), { tier: 'current', price: 2500 })
  // Cheapest price wins across several subscriptions, whatever the tier is called.
  const mixed = [sub(5, 'current', 3000), sub(5, 'current', 2500)]
  assert.deepEqual(lockedRate(resolvePriceLock(5, mixed, [{ course: 5, status: 'active' }], now), 5, mixed), { tier: 'current', price: 2500 })
})

test('no lock means no locked tier', () => {
  assert.equal(lockedTier(resolvePriceLock(5, [], [], now), 5, []), null)
  assert.equal(lockedTier(resolvePriceLock(5, [{ course: 5, priceLocked: false }], [], now), 5, []), null)
})

test('start options: Immediately plus the next January, February and March (Lagos time)', () => {
  const options = startOptions([], now)
  assert.deepEqual(options.map((o) => o.id), ['now', '2027-01', '2027-02', '2027-03'])
  assert.deepEqual(options.map((o) => o.label), ['Immediately', 'January 2027', 'February 2027', 'March 2027'])
  assert.equal(options[0], IMMEDIATE)
  assert.equal(options[1]!.startsAt, '2026-12-31T23:00:00.000Z') // midnight 1 Jan, Lagos
  assert.equal(options[1]!.startsAt, new Date(lagosMidnight(2027, 0)).toISOString())
})

test('start options drop months that have already begun and never invent a past year', () => {
  assert.deepEqual(startOptions([], Date.parse('2027-02-10T09:00:00Z')).map((o) => o.id), ['now', '2027-03'])
  assert.deepEqual(startOptions([], Date.parse('2027-04-01T09:00:00Z')).map((o) => o.id), ['now'])
  assert.deepEqual(startOptions([], Date.parse('2026-06-01T09:00:00Z')).map((o) => o.id), ['now'])
})

test('start options: owner-configured dates win, disabled and past ones are dropped, labels can be set', () => {
  const configured = [
    { startsAt: '2027-02-08T00:00:00.000Z', label: 'February cohort (8 Feb)' },
    { startsAt: '2027-01-11T00:00:00.000Z', enabled: false },
    { startsAt: '2026-11-01T00:00:00.000Z' },
    { startsAt: '2027-03-01T00:00:00.000Z' },
  ]
  const options = startOptions(configured, now)
  assert.deepEqual(options.map((o) => o.id), ['now', '2027-02', '2027-03'])
  assert.equal(options[1]!.label, 'February cohort (8 Feb)')
  assert.equal(options[2]!.label, 'March 2027')
})

test('only an offered start is accepted; no choice means immediately', () => {
  const options = startOptions([], now)
  assert.equal(resolveStart(undefined, options)?.id, 'now')
  assert.equal(resolveStart('', options)?.id, 'now')
  assert.equal(resolveStart('2027-02', options)?.startsAt, new Date(lagosMidnight(2027, 1)).toISOString())
  assert.equal(resolveStart('2027-05', options), null)
  assert.equal(resolveStart('2026-12-25T00:00:00Z', options), null)
})
