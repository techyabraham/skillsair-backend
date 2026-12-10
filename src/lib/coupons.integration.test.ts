/**
 * Runs against a real Postgres (set DATABASE_URI to a throwaway database that has had
 * `npx payload migrate` applied). Skipped when DATABASE_URI is not set, so `npm test` stays
 * hermetic. Run with: npm run test:integration
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from '@payloadcms/db-postgres'

const enabled = Boolean(process.env.DATABASE_URI)

test('coupon places: integration (real Postgres)', { skip: !enabled && 'DATABASE_URI not set' }, async (t) => {
  const { getPayload } = await import('payload')
  const { default: config } = await import('../../payload.config.js')
  const coupons = await import('./coupons.js')
  const payload = await getPayload({ config })
  const db = (payload.db as unknown as { drizzle: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Array<Record<string, number | string>> }> } }).drizzle
  const stamp = Date.now()
  const hour = 3_600_000

  async function makeUsers(count: number, tag: string): Promise<number[]> {
    const ids: number[] = []
    for (let i = 0; i < count; i++) {
      const r = await db.execute(sql`INSERT INTO users (first_name, last_name, email) VALUES ('T', ${tag}, ${`${tag}-${stamp}-${i}@test.local`}) RETURNING id`)
      ids.push(Number(r.rows[0]!.id))
    }
    return ids
  }
  async function makeCoupon(code: string, max: number, opts: { price?: number; startsAt?: number; endsAt?: number; active?: boolean } = {}): Promise<number> {
    const doc = await payload.create({
      collection: 'scholarship-coupons',
      data: {
        code, label: 'test', price: opts.price ?? 2500, isActive: opts.active ?? true, maxRedemptions: max,
        startsAt: new Date(opts.startsAt ?? stamp - hour).toISOString(), endsAt: new Date(opts.endsAt ?? stamp + 24 * hour).toISOString(),
      },
      overrideAccess: true,
      context: { skipPlanSync: true },
    })
    return Number(doc.id)
  }
  // Coupons only work while the owner's master switch is on.
  await payload.updateGlobal({ slug: 'scholarship-window', data: { couponsEnabled: true } as never, overrideAccess: true, context: { skipPlanSync: true } })
  const course = await payload.create({
    collection: 'courses',
    data: { title: `Coupon test ${stamp}`, slug: `coupon-test-${stamp}`, level: 'beginner', status: 'published', price: 3000, standardPrice: 100_000, standardMonthlyPrice: 40_000 } as never,
    overrideAccess: true,
  })
  const plan = await payload.create({
    collection: 'plans',
    data: { name: 'Coupon test plan', course: Number(course.id), price: 2500, interval: 'monthly', kind: 'scholarship', scholarshipTier: 'coupon', paystackPlanCode: `PLN_coupon_${stamp}`, isActive: true } as never,
    overrideAccess: true,
  })
  const planId = Number(plan.id)
  const failsWith = (promise: Promise<unknown>, pattern: RegExp) => assert.rejects(promise, pattern)

  await t.test('150 people racing for 100 places: exactly 100 get one, 50 are told it is sold out', async () => {
    const couponId = await makeCoupon(`RACE${stamp}`, 100)
    const users = await makeUsers(150, 'race')
    const results = await Promise.allSettled(users.map((userId) => coupons.reserveCoupon(payload, { code: `RACE${stamp}`, userId, planId, planPrice: 2500 })))
    const won = results.filter((r) => r.status === 'fulfilled').length
    const lost = results.filter((r) => r.status === 'rejected')
    assert.equal(won, 100)
    assert.equal(lost.length, 50)
    for (const r of lost) assert.match(String((r as PromiseRejectedResult).reason?.message), /places have been taken/)
    const count = await db.execute(sql`SELECT count(*)::int AS n FROM coupon_redemptions WHERE coupon_id = ${couponId} AND status = 'reserved'`)
    assert.equal(Number(count.rows[0]!.n), 100)
    const check = await coupons.checkCoupon(payload, `race${stamp}`)
    assert.equal(check.ok, false)
  })

  await t.test('a learner who retries checkout re-uses their own place instead of taking a second', async () => {
    const couponId = await makeCoupon(`RETRY${stamp}`, 2)
    const [a, b, c] = await makeUsers(3, 'retry')
    const first = await coupons.reserveCoupon(payload, { code: `RETRY${stamp}`, userId: a!, planId, planPrice: 2500 })
    const again = await coupons.reserveCoupon(payload, { code: `RETRY${stamp}`, userId: a!, planId, planPrice: 2500 })
    assert.equal(first.redemptionId, again.redemptionId)
    await coupons.reserveCoupon(payload, { code: `RETRY${stamp}`, userId: b!, planId, planPrice: 2500 })
    await failsWith(coupons.reserveCoupon(payload, { code: `RETRY${stamp}`, userId: c!, planId, planPrice: 2500 }), /places have been taken/)
    const rows = await db.execute(sql`SELECT count(*)::int AS n FROM coupon_redemptions WHERE coupon_id = ${couponId}`)
    assert.equal(Number(rows.rows[0]!.n), 2)
  })

  await t.test('the same learner double-clicking at once still gets one place', async () => {
    const couponId = await makeCoupon(`DBL${stamp}`, 10)
    const [u] = await makeUsers(1, 'dbl')
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => coupons.reserveCoupon(payload, { code: `DBL${stamp}`, userId: u!, planId, planPrice: 2500 })))
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5)
    const rows = await db.execute(sql`SELECT count(*)::int AS n FROM coupon_redemptions WHERE coupon_id = ${couponId}`)
    assert.equal(Number(rows.rows[0]!.n), 1)
  })

  await t.test('paying turns a hold into a paid use; a paid learner cannot use the code again', async () => {
    const couponId = await makeCoupon(`PAY${stamp}`, 5)
    const [u] = await makeUsers(1, 'pay')
    const order = await db.execute(sql`INSERT INTO orders (user_id, type, amount, currency, status, reference) VALUES (${u!}, 'subscription', 2830, 'NGN', 'success', ${`ref-${stamp}-pay`}) RETURNING id`)
    const orderId = Number(order.rows[0]!.id)
    const hold = await coupons.reserveCoupon(payload, { code: `PAY${stamp}`, userId: u!, planId, planPrice: 2500 })
    await coupons.attachOrder(payload, hold.redemptionId, orderId)
    assert.equal(await coupons.redeemForOrder(payload, orderId), 'redeemed')
    assert.equal(await coupons.redeemForOrder(payload, orderId), 'already_redeemed')
    await failsWith(coupons.reserveCoupon(payload, { code: `PAY${stamp}`, userId: u!, planId, planPrice: 2500 }), /already used/)
    const check = await coupons.checkCoupon(payload, `PAY${stamp}`, u!)
    assert.equal(check.ok, false)
    assert.equal(check.ok === false && check.reason, 'already_used')
    const other = await coupons.checkCoupon(payload, `PAY${stamp}`)
    assert.equal(other.ok && other.coupon.remaining, 4)
    assert.equal(couponId > 0, true)
  })

  await t.test('expired holds stop counting at once and are released by the job, unless the order was paid', async () => {
    await makeCoupon(`EXP${stamp}`, 1, { startsAt: stamp - 5 * hour })
    const [a, b] = await makeUsers(2, 'exp')
    const past = stamp - 2 * hour
    const hold = await coupons.reserveCoupon(payload, { code: `EXP${stamp}`, userId: a!, planId, planPrice: 2500, now: past })
    // The hold was made two hours ago and has expired, so the one place is free again.
    const second = await coupons.reserveCoupon(payload, { code: `EXP${stamp}`, userId: b!, planId, planPrice: 2500 })
    assert.ok(second.redemptionId !== hold.redemptionId)
    // A paid order's hold is never released, even when it is old.
    const order = await db.execute(sql`INSERT INTO orders (user_id, type, amount, currency, status, reference) VALUES (${a!}, 'subscription', 2830, 'NGN', 'success', ${`ref-${stamp}-exp`}) RETURNING id`)
    await coupons.attachOrder(payload, hold.redemptionId, Number(order.rows[0]!.id))
    const released = await coupons.releaseExpiredReservations(payload)
    assert.ok(released >= 0)
    const status = await db.execute(sql`SELECT status FROM coupon_redemptions WHERE id = ${hold.redemptionId}`)
    assert.equal(status.rows[0]!.status, 'reserved')
    // And a late-paying learner is still honoured.
    assert.equal(await coupons.redeemForOrder(payload, Number(order.rows[0]!.id)), 'redeemed')
  })

  await t.test('a hold that expired and was released is still honoured when the payment arrives late', async () => {
    await makeCoupon(`LATE${stamp}`, 1, { startsAt: stamp - 5 * hour })
    const [a] = await makeUsers(1, 'late')
    const hold = await coupons.reserveCoupon(payload, { code: `LATE${stamp}`, userId: a!, planId, planPrice: 2500, now: stamp - 2 * hour })
    const order = await db.execute(sql`INSERT INTO orders (user_id, type, amount, currency, status, reference) VALUES (${a!}, 'subscription', 2830, 'NGN', 'pending', ${`ref-${stamp}-late`}) RETURNING id`)
    const orderId = Number(order.rows[0]!.id)
    await coupons.attachOrder(payload, hold.redemptionId, orderId)
    assert.ok((await coupons.releaseExpiredReservations(payload)) >= 1)
    await db.execute(sql`UPDATE orders SET status = 'success' WHERE id = ${orderId}`)
    assert.equal(await coupons.redeemForOrder(payload, orderId), 'redeemed')
    const status = await db.execute(sql`SELECT status FROM coupon_redemptions WHERE id = ${hold.redemptionId}`)
    assert.equal(status.rows[0]!.status, 'redeemed')
  })

  await t.test('starting checkout twice then paying the FIRST order still redeems the one place', async () => {
    const couponId = await makeCoupon(`TWICE${stamp}`, 1)
    const [a, b] = await makeUsers(2, 'twice')
    const hold = await coupons.reserveCoupon(payload, { code: `TWICE${stamp}`, userId: a!, planId, planPrice: 2500 })
    const first = await db.execute(sql`INSERT INTO orders (user_id, type, amount, currency, status, reference) VALUES (${a!}, 'subscription', 2830, 'NGN', 'success', ${`ref-${stamp}-tw1`}) RETURNING id`)
    const second = await db.execute(sql`INSERT INTO orders (user_id, type, amount, currency, status, reference) VALUES (${a!}, 'subscription', 2830, 'NGN', 'pending', ${`ref-${stamp}-tw2`}) RETURNING id`)
    await coupons.attachOrder(payload, hold.redemptionId, Number(first.rows[0]!.id))
    const again = await coupons.reserveCoupon(payload, { code: `TWICE${stamp}`, userId: a!, planId, planPrice: 2500 })
    assert.equal(again.redemptionId, hold.redemptionId)
    await coupons.attachOrder(payload, again.redemptionId, Number(second.rows[0]!.id)) // now points at the newer order
    // The learner pays the first order. Without the hint nothing would be found.
    assert.equal(await coupons.redeemForOrder(payload, Number(first.rows[0]!.id)), 'none')
    assert.equal(await coupons.redeemForOrder(payload, Number(first.rows[0]!.id), hold.redemptionId), 'redeemed')
    // The single place is now genuinely used, so nobody else can take it.
    await failsWith(coupons.reserveCoupon(payload, { code: `TWICE${stamp}`, userId: b!, planId, planPrice: 2500 }), /places have been taken/)
    assert.equal(couponId > 0, true)
  })

  await t.test('inactive, not-yet-started and ended codes are refused; unknown or junk codes too', async () => {
    await makeCoupon(`OFF${stamp}`, 5, { active: false })
    await makeCoupon(`SOON${stamp}`, 5, { startsAt: stamp + hour, endsAt: stamp + 2 * hour })
    await makeCoupon(`OLD${stamp}`, 5, { startsAt: stamp - 3 * hour, endsAt: stamp - hour })
    const [u] = await makeUsers(1, 'refuse')
    await failsWith(coupons.reserveCoupon(payload, { code: `OFF${stamp}`, userId: u!, planId, planPrice: 2500 }), /no longer available/)
    await failsWith(coupons.reserveCoupon(payload, { code: `SOON${stamp}`, userId: u!, planId, planPrice: 2500 }), /not active yet/)
    await failsWith(coupons.reserveCoupon(payload, { code: `OLD${stamp}`, userId: u!, planId, planPrice: 2500 }), /has ended/)
    await failsWith(coupons.reserveCoupon(payload, { code: 'NOPE-NOT-A-CODE', userId: u!, planId, planPrice: 2500 }), /not valid/)
    await failsWith(coupons.reserveCoupon(payload, { code: "x'; DROP TABLE users;--", userId: u!, planId, planPrice: 2500 }), /not valid/)
    await failsWith(coupons.reserveCoupon(payload, { code: undefined, userId: u!, planId, planPrice: 2500 }), /not valid/)
    assert.deepEqual((await coupons.checkCoupon(payload, `off${stamp}`)).ok, false)
  })

  await t.test('the code is case-insensitive and a coupon can be switched off instantly', async () => {
    const couponId = await makeCoupon(`CASE${stamp}`, 3)
    const [u] = await makeUsers(1, 'case')
    const check = await coupons.checkCoupon(payload, `  case${stamp}  `, u)
    assert.equal(check.ok, true)
    await payload.update({ collection: 'scholarship-coupons', id: couponId, data: { isActive: false }, overrideAccess: true, context: { skipPlanSync: true } })
    await failsWith(coupons.reserveCoupon(payload, { code: `CASE${stamp}`, userId: u!, planId, planPrice: 2500 }), /no longer available/)
  })

  after(() => setTimeout(() => process.exit(0), 100))

  await t.test('coupons are refused while the master switch is off, and work again when it is back on', async () => {
    await makeCoupon(`SWITCH${stamp}`, 5)
    const [u] = await makeUsers(1, 'switch')
    await payload.updateGlobal({ slug: 'scholarship-window', data: { couponsEnabled: false } as never, overrideAccess: true, context: { skipPlanSync: true } })
    try {
      const check = await coupons.checkCoupon(payload, `SWITCH${stamp}`, u)
      assert.equal(check.ok, false)
      await failsWith(coupons.reserveCoupon(payload, { code: `SWITCH${stamp}`, userId: u!, planId, planPrice: 2500 }), /not running right now/)
      assert.equal(await coupons.featuredCoupon(payload), null)
    } finally {
      await payload.updateGlobal({ slug: 'scholarship-window', data: { couponsEnabled: true } as never, overrideAccess: true, context: { skipPlanSync: true } })
    }
    assert.equal((await coupons.checkCoupon(payload, `SWITCH${stamp}`, u)).ok, true)
  })

  await t.test('a coupon only works on the plan at its own price', async () => {
    await makeCoupon(`PRICE${stamp}`, 5, { price: 2000 })
    const [u] = await makeUsers(1, 'price')
    await failsWith(coupons.reserveCoupon(payload, { code: `PRICE${stamp}`, userId: u!, planId, planPrice: 2500 }), /not valid for this price/)
    const ok = await coupons.reserveCoupon(payload, { code: `PRICE${stamp}`, userId: u!, planId, planPrice: 2000 })
    assert.ok(ok.redemptionId)
  })
})
