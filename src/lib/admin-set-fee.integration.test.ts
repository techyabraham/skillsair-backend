/**
 * The owner sets the scholarship fee and the coupon switch in Studio. Real Postgres and Redis
 * (set DATABASE_URI, REDIS_URL, JWT_SECRET); only Paystack's HTTP API is faked. Skipped when
 * DATABASE_URI is not set. Run with: npm run test:integration
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from '@payloadcms/db-postgres'
import type { PayloadRequest } from 'payload'

const enabled = Boolean(process.env.DATABASE_URI)

test('admin sets the fee and the coupon switch (real DB, fake Paystack)', { skip: !enabled && 'DATABASE_URI not set' }, async (t) => {
  process.env.JWT_SECRET ??= 'integration-test-secret-integration-test-secret'
  process.env.PAYSTACK_SECRET_KEY ??= 'sk_test_fake'
  const { getPayload } = await import('payload')
  const { default: config } = await import('../../payload.config.js')
  const { signAccessToken } = await import('./jwt.js')
  const { initiatePaymentEndpoint } = await import('../endpoints/payments/initiate.js')
  const { buildOffer, findPublishedCourseBySlug } = await import('./offers.js')
  const { syncScholarshipPlans } = await import('./scholarship-plans.js')
  const { getScholarshipFee } = await import('./pricing.js')
  const { planCharge } = await import('./scholarship-tiers.js')

  const payload = await getPayload({ config })
  const db = (payload.db as unknown as { drizzle: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Array<Record<string, any>> }> } }).drizzle
  const stamp = Date.now()
  const DAY = 86_400_000

  /* ---------- a fake Paystack: creating plans only ---------- */
  type Call = { method: string; path: string; body: any }
  const calls: Call[] = []
  let planCounter = 0
  let failPlans = false
  const planKobo = new Map<string, number>()
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(typeof input === 'string' ? input : input.url ?? input)
    if (!url.startsWith('https://api.paystack.co')) return realFetch(input, init)
    const path = url.slice('https://api.paystack.co'.length)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, path, body })
    if (method === 'POST' && path === '/plan') {
      if (failPlans) return new Response(JSON.stringify({ status: false, message: 'paystack is down' }), { status: 500 })
      const code = `PLN_admin_${stamp}_${++planCounter}`
      planKobo.set(code, body.amount)
      return new Response(JSON.stringify({ status: true, message: 'ok', data: { plan_code: code } }), { status: 200 })
    }
    if (method === 'GET' && path.startsWith('/plan/')) {
      const code = decodeURIComponent(path.slice('/plan/'.length))
      return planKobo.has(code)
        ? new Response(JSON.stringify({ status: true, message: 'ok', data: { plan_code: code, amount: planKobo.get(code), currency: 'NGN', interval: 'monthly' } }), { status: 200 })
        : new Response(JSON.stringify({ status: false, message: 'Plan not found' }), { status: 404 })
    }
    if (method === 'POST' && path === '/transaction/initialize') {
      return new Response(JSON.stringify({ status: true, message: 'ok', data: { authorization_url: 'https://paystack.test/pay/x', access_code: 'AC', reference: body.reference } }), { status: 200 })
    }
    return new Response(JSON.stringify({ status: false, message: `unexpected Paystack call ${method} ${path}` }), { status: 500 })
  }) as typeof fetch
  // Expected charges come from the same rules the checkout uses, so the suite holds whether or not VAT is on.
  const chargeKobo = (price: number, tier: 'current' | 'coupon' = 'current') => planCharge({ price, kind: 'scholarship', scholarshipTier: tier }).totalKobo
  const planPosts = () => calls.filter((c) => c.method === 'POST' && c.path === '/plan')

  /* ---------- a programme and a window ---------- */
  const slug = `admin-fee-${stamp}`
  const course = await payload.create({ collection: 'courses', data: { title: `AdminFee ${stamp}`, slug, level: 'beginner', status: 'published', price: 2000, standardPrice: 100_000, standardMonthlyPrice: 40_000 } as any, overrideAccess: true })
  const courseId = Number(course.id)
  const save = (data: Record<string, unknown>) => payload.updateGlobal({ slug: 'scholarship-window', data: { isOpen: true, opensAt: new Date(stamp - DAY).toISOString(), closesAt: new Date(stamp + 10 * DAY).toISOString(), startOptions: [], ...data } as any, overrideAccess: true })
  const plansOf = async (tier: string) => (await payload.find({ collection: 'plans', where: { and: [{ course: { equals: courseId } }, { scholarshipTier: { equals: tier } }] }, depth: 0, limit: 50, sort: 'createdAt', overrideAccess: true })).docs as any[]
  const offerFor = async (userId?: number, couponCode?: string) => buildOffer(payload, (await findPublishedCourseBySlug(payload, slug))!, userId, { couponCode })
  let userCounter = 0
  async function newUser() {
    userCounter++
    const r = await db.execute(sql`INSERT INTO users (first_name, last_name, email) VALUES ('Fee', ${String(userCounter)}, ${`fee-${stamp}-${userCounter}@test.local`}) RETURNING id`)
    const id = Number(r.rows[0]!.id)
    return { id, token: signAccessToken(id, 'student'), ip: `10.8.${userCounter}.1` }
  }
  const asRequest = (user: { token: string; ip: string }, body: unknown): PayloadRequest =>
    ({ payload, url: 'http://test/api/x', headers: new Headers({ authorization: `Bearer ${user.token}`, 'x-forwarded-for': user.ip }), json: async () => body }) as unknown as PayloadRequest
  const initiate = async (user: Awaited<ReturnType<typeof newUser>>, body: Record<string, unknown>) => {
    const res = await initiatePaymentEndpoint.handler(asRequest(user, body) as any)
    return { status: res.status, json: (await res.json()) as any }
  }

  await t.test('a fresh install defaults to ₦2,500 with coupons off', async () => {
    assert.equal(await getScholarshipFee(payload), 2500)
    const defaults = await db.execute(sql`SELECT column_name, column_default FROM information_schema.columns WHERE table_name = 'scholarship_window' AND column_name IN ('scholarship_price', 'coupons_enabled')`)
    const byName = Object.fromEntries(defaults.rows.map((row) => [row.column_name, String(row.column_default)]))
    assert.match(byName.scholarship_price!, /^2500/)
    assert.match(byName.coupons_enabled!, /false/)
  })

  await t.test('a dry run reports what would happen and makes no Paystack call', async () => {
    const before = planPosts().length
    const result = await syncScholarshipPlans(payload, { execute: false, fee: 2500 })
    assert.equal(planPosts().length, before)
    assert.ok(result.report.some((line) => line.includes(`AdminFee ${stamp}`) && line.includes('would create current plan ₦2,500')))
    assert.equal((await plansOf('current')).length, 0)
  })

  await t.test('saving ₦2,500 in Studio creates the plan at the charged amount (no VAT unless VAT_RATE is set)', async () => {
    await save({ scholarshipPrice: 2500, couponsEnabled: false })
    const plans = await plansOf('current')
    assert.equal(plans.length, 1)
    assert.equal(plans[0].price, 2500)
    assert.equal(plans[0].isActive, true)
    assert.equal(planKobo.get(plans[0].paystackPlanCode), chargeKobo(2500))
    const refreshed = await payload.findByID({ collection: 'courses', id: courseId, depth: 0, overrideAccess: true }) as any
    assert.equal(refreshed.price, 2500)
    const u = await newUser()
    const offer = await offerFor(u.id)
    assert.equal(offer.price, 2500)
    assert.equal(offer.couponsEnabled, false)
    assert.equal(offer.monthlyCharge?.price, 2500)
    assert.equal(offer.monthlyCharge?.total, chargeKobo(2500) / 100)
  })

  await t.test('VAT is off by default: ₦2,500 is charged as ₦2,500 + the Paystack fee, with no VAT line', async () => {
    assert.ok(!process.env.VAT_RATE, 'run this suite without VAT_RATE')
    const u = await newUser()
    const offer = await offerFor(u.id)
    assert.equal(offer.monthlyCharge?.vat, 0)
    assert.equal(offer.monthlyCharge?.total, 2500 + (offer.monthlyCharge?.fee ?? 0))
  })

  await t.test('saving the same fee again changes nothing and makes no Paystack call', async () => {
    const before = planPosts().length
    await save({ scholarshipPrice: 2500 })
    assert.equal(planPosts().length, before)
    assert.equal((await plansOf('current')).length, 1)
  })

  const oldLearner = await newUser()
  await t.test('a learner who joins at ₦2,500 is locked to it', async () => {
    const [plan] = await plansOf('current')
    const sub = await payload.create({ collection: 'subscriptions', data: { user: oldLearner.id, plan: plan.id, course: courseId, status: 'expired', priceLocked: true, billing: 'card', currentPeriodStart: new Date(stamp - 60 * DAY).toISOString(), currentPeriodEnd: new Date(stamp - 30 * DAY).toISOString() } as any, overrideAccess: true })
    await payload.create({ collection: 'enrollments', data: { student: oldLearner.id, course: courseId, status: 'active', orderId: 'old', subscription: sub.id } as any, overrideAccess: true })
    const offer = await offerFor(oldLearner.id)
    assert.equal(offer.priceLocked, true)
    assert.equal(offer.price, 2500)
  })

  let oldPlanId = 0
  await t.test('the owner raises the fee to ₦3,000: a new plan goes live, the ₦2,500 plan is switched off but kept', async () => {
    oldPlanId = (await plansOf('current'))[0].id
    await save({ scholarshipPrice: 3000 })
    const plans = await plansOf('current')
    assert.equal(plans.length, 2, 'the old plan is never deleted')
    const active = plans.filter((p) => p.isActive)
    assert.equal(active.length, 1)
    assert.equal(active[0].price, 3000)
    assert.equal(planKobo.get(active[0].paystackPlanCode), chargeKobo(3000))
    assert.equal(plans.find((p) => p.id === oldPlanId).isActive, false)
    const refreshed = await payload.findByID({ collection: 'courses', id: courseId, depth: 0, overrideAccess: true }) as any
    assert.equal(refreshed.price, 3000)
  })

  await t.test('new learners see ₦3,000; the ₦2,500 learner keeps ₦2,500', async () => {
    const fresh = await newUser()
    const offer = await offerFor(fresh.id)
    assert.equal(offer.price, 3000)
    assert.equal(offer.monthlyCharge?.price, 3000)
    assert.equal(offer.monthlyCharge?.total, chargeKobo(3000) / 100)
    const kept = await offerFor(oldLearner.id)
    assert.equal(kept.price, 2500)
    assert.equal(kept.scholarshipPlanId, oldPlanId)
    assert.equal(kept.monthlyCharge?.total, chargeKobo(2500) / 100)
  })

  await t.test('a new learner cannot buy the old ₦2,500 plan by its id, but the locked learner can restart on it', async () => {
    const fresh = await newUser()
    const blocked = await initiate(fresh, { type: 'subscription', planId: String(oldPlanId), paymentMethod: 'paystack' })
    assert.ok([400, 404].includes(blocked.status), JSON.stringify(blocked.json))
    const kept = await initiate(oldLearner, { type: 'subscription', planId: String(oldPlanId), paymentMethod: 'paystack' })
    assert.equal(kept.status, 201, JSON.stringify(kept.json))
  })

  await t.test('coupons: off means no coupon box, no code works, no coupon plan is created', async () => {
    const code = `FEE${stamp}`
    await payload.create({ collection: 'scholarship-coupons', data: { code, label: 'fee test', price: 2000, isActive: true, maxRedemptions: 5, startsAt: new Date(stamp - DAY).toISOString(), endsAt: new Date(stamp + 5 * DAY).toISOString() }, overrideAccess: true })
    assert.equal((await plansOf('coupon')).length, 0, 'switch is off, so no coupon plan')
    const u = await newUser()
    const offer = await offerFor(u.id, code)
    assert.equal(offer.couponsEnabled, false)
    assert.equal(offer.coupon?.applied, false)
    assert.equal(offer.price, 3000)
  })

  await t.test('coupons: switching on creates the coupon-priced plan, and the code now works at its own price', async () => {
    await save({ couponsEnabled: true })
    const code = `FEE${stamp}`
    const couponPlans = (await plansOf('coupon')).filter((p) => p.isActive)
    assert.equal(couponPlans.length, 1)
    assert.equal(couponPlans[0].price, 2000)
    assert.equal(planKobo.get(couponPlans[0].paystackPlanCode) , planCharge({ price: 2000, kind: 'scholarship', scholarshipTier: 'coupon' }).totalKobo)
    const u = await newUser()
    const offer = await offerFor(u.id, code)
    assert.equal(offer.couponsEnabled, true)
    assert.equal(offer.coupon?.applied, true)
    assert.equal(offer.price, 2000)
    assert.equal(offer.scholarshipPlanId, couponPlans[0].id)
    // The plan decides the price: the code does nothing on the regular plan.
    const [regular] = (await plansOf('current')).filter((p) => p.isActive)
    const r = await initiate(u, { type: 'subscription', planId: String(regular.id), paymentMethod: 'paystack', couponCode: code })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    const order = (await payload.findByID({ collection: 'orders', id: r.json.data.orderId, depth: 0, overrideAccess: true })) as any
    assert.equal(order.amount, chargeKobo(3000) / 100)
  })

  await t.test('if Paystack is down the save is refused and nothing changes; saving again once it is back works', async () => {
    failPlans = true
    const planCountBefore = (await plansOf('current')).length
    await assert.rejects(save({ scholarshipPrice: 3500 }), /could not be set up/)
    assert.equal(await getScholarshipFee(payload), 3000, 'the fee was not saved')
    assert.equal((await plansOf('current')).length, planCountBefore)
    assert.equal((await plansOf('current')).filter((p) => p.isActive).length, 1)
    failPlans = false
    await save({ scholarshipPrice: 3500 })
    assert.equal(await getScholarshipFee(payload), 3500)
    assert.equal((await plansOf('current')).filter((p) => p.isActive)[0].price, 3500)
  })

  await t.test('a fee outside the allowed range is refused', async () => {
    await assert.rejects(save({ scholarshipPrice: 5 }))
    await assert.rejects(save({ scholarshipPrice: 999_999 }))
    assert.equal(await getScholarshipFee(payload), 3500)
  })

  await t.test('put the fee back to ₦2,500 for the next test run', async () => {
    await save({ scholarshipPrice: 2500, couponsEnabled: false })
    assert.equal(await getScholarshipFee(payload), 2500)
  })
})

after(() => setTimeout(() => process.exit(0), 200).unref())
