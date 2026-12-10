/**
 * End to end, against a real Postgres and Redis (set DATABASE_URI, REDIS_URL, JWT_SECRET): real
 * authentication, the real checkout endpoints, real fulfilment, real billing helpers. Only
 * Paystack's HTTP API is faked. Skipped when DATABASE_URI is not set.
 * Run with: npm run test:integration
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from '@payloadcms/db-postgres'
import type { PayloadRequest } from 'payload'

// These scenarios cover the VAT-on pricing (₦3,376 etc.). VAT is off by default now, so switch it on for this suite;
// admin-set-fee.integration.test.ts covers the default (no VAT).
process.env.VAT_RATE = '0.075'

const enabled = Boolean(process.env.DATABASE_URI)

test('year-end cohort: checkout, coupon, VAT, locked ₦2,000 rate and later starts (real DB, fake Paystack)', { skip: !enabled && 'DATABASE_URI not set' }, async (t) => {
  process.env.JWT_SECRET ??= 'integration-test-secret-integration-test-secret'
  const { getPayload } = await import('payload')
  const { default: config } = await import('../../payload.config.js')
  const { signAccessToken } = await import('./jwt.js')
  const { initiatePaymentEndpoint } = await import('../endpoints/payments/initiate.js')
  const { subscribeEndpoint } = await import('../endpoints/subscriptions/subscribe.js')
  const { buildOffer, findPublishedCourseBySlug } = await import('./offers.js')
  const { fulfillOrder } = await import('./order-fulfillment.js')
  const { scheduleDeferredBilling } = await import('./deferred-billing.js')
  const { requireCourseAccess } = await import('./course-access.js')
  const { startProgrammeNow } = await import('./start-now.js')
  const { planDayStart } = await import('./guided-plan.js')
  const { releaseExpiredReservations } = await import('./coupons.js')

  const payload = await getPayload({ config })
  const db = (payload.db as unknown as { drizzle: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Array<Record<string, any>> }> } }).drizzle
  const stamp = Date.now()
  const DAY = 86_400_000

  /* ---------- a fake Paystack ---------- */
  type Call = { method: string; path: string; body: any }
  const calls: Call[] = []
  const planKobo = new Map<string, number>()
  const orderAmountKobo = new Map<string, number>()
  let reusableCard = true
  let failInitialize = false
  let subscriptionCounter = 0
  let failDisable = false
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(typeof input === 'string' ? input : input.url ?? input)
    if (!url.startsWith('https://api.paystack.co')) return realFetch(input, init)
    const path = url.slice('https://api.paystack.co'.length)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, path, body })
    const ok = (data: unknown) => new Response(JSON.stringify({ status: true, message: 'ok', data }), { status: 200 })
    if (method === 'GET' && path.startsWith('/plan/')) {
      const code = decodeURIComponent(path.slice('/plan/'.length))
      return planKobo.has(code) ? ok({ plan_code: code, amount: planKobo.get(code), currency: 'NGN', interval: 'monthly' }) : new Response(JSON.stringify({ status: false, message: 'plan not found' }), { status: 404 })
    }
    if (method === 'POST' && path === '/transaction/initialize') {
      if (failInitialize) return new Response(JSON.stringify({ status: false, message: 'paystack is down' }), { status: 500 })
      orderAmountKobo.set(body.reference, body.amount)
      return ok({ authorization_url: `https://paystack.test/pay/${body.reference}`, access_code: 'AC', reference: body.reference })
    }
    if (method === 'GET' && path.startsWith('/transaction/verify/')) {
      const reference = decodeURIComponent(path.slice('/transaction/verify/'.length))
      return ok({
        id: 1, domain: 'test', status: 'success', reference, amount: orderAmountKobo.get(reference) ?? 0, currency: 'NGN', paid_at: new Date().toISOString(), created_at: new Date().toISOString(),
        channel: 'card', customer: { email: 'x@test.local', customer_code: `CUS_${reference}` }, authorization: { authorization_code: `AUTH_${reference}`, channel: 'card', reusable: reusableCard }, metadata: {},
      })
    }
    if (method === 'POST' && path === '/subscription') {
      subscriptionCounter++
      return ok({ subscription_code: `SUB_${stamp}_${subscriptionCounter}`, email_token: `tok_${subscriptionCounter}`, next_payment_date: body.start_date })
    }
    if (method === 'POST' && path === '/subscription/disable') {
      if (failDisable) return new Response(JSON.stringify({ status: false, message: 'cannot disable right now' }), { status: 500 })
      return ok({})
    }
    return new Response(JSON.stringify({ status: false, message: `unexpected Paystack call ${method} ${path}` }), { status: 500 })
  }) as typeof fetch
  process.env.PAYSTACK_SECRET_KEY ??= 'sk_test_fake'

  /* ---------- data: a programme with every plan ---------- */
  const { planCharge } = await import('./scholarship-tiers.js')
  const slug = `e2e-${stamp}`
  const course = await payload.create({ collection: 'courses', data: { title: `E2E ${stamp}`, slug, level: 'beginner', status: 'published', price: 3000, standardPrice: 100_000, standardMonthlyPrice: 40_000 } as any, overrideAccess: true })
  const courseId = Number(course.id)
  const mkPlan = async (tier: 'legacy' | 'current' | 'coupon' | 'standard', price: number) => {
    const code = `PLN_${tier}_${stamp}`
    const data: any = { name: `${tier} plan`, course: courseId, price, interval: 'monthly', paystackPlanCode: code, isActive: true, kind: tier === 'standard' ? 'standard' : 'scholarship', ...(tier === 'standard' ? {} : { scholarshipTier: tier }) }
    const doc = await payload.create({ collection: 'plans', data, overrideAccess: true })
    planKobo.set(code, planCharge({ price, kind: data.kind, scholarshipTier: data.scholarshipTier }).totalKobo)
    return { id: Number(doc.id), code }
  }
  const legacy = await mkPlan('legacy', 2000)
  const current = await mkPlan('current', 3000)
  const coupon = await mkPlan('coupon', 2500)
  const standard = await mkPlan('standard', 40_000)

  const setWindow = (open: boolean) => payload.updateGlobal({ slug: 'scholarship-window', data: { couponsEnabled: true, isOpen: open, opensAt: new Date(stamp - DAY).toISOString(), closesAt: new Date(stamp + (open ? 10 : -1) * DAY).toISOString(), startOptions: [] } as any, overrideAccess: true, context: { skipPlanSync: true } })
  await setWindow(true)
  const code = `YEAREND${stamp}`
  const couponDoc = await payload.create({ collection: 'scholarship-coupons', data: { code, label: 'e2e', price: 2500, isActive: true, maxRedemptions: 3, startsAt: new Date(stamp - DAY).toISOString(), endsAt: new Date(stamp + 5 * DAY).toISOString() }, overrideAccess: true, context: { skipPlanSync: true } })

  let userCounter = 0
  async function newUser(): Promise<{ id: number; token: string; ip: string }> {
    userCounter++
    const r = await db.execute(sql`INSERT INTO users (first_name, last_name, email) VALUES ('E2E', ${String(userCounter)}, ${`e2e-${stamp}-${userCounter}@test.local`}) RETURNING id`)
    const id = Number(r.rows[0]!.id)
    return { id, token: signAccessToken(id, 'student'), ip: `10.9.${userCounter}.1` }
  }
  const asRequest = (user: { token: string; ip: string }, body: unknown, url = 'http://test/api/x'): PayloadRequest =>
    ({ payload, url, headers: new Headers({ authorization: `Bearer ${user.token}`, 'x-forwarded-for': user.ip }), json: async () => body }) as unknown as PayloadRequest
  async function initiate(user: Awaited<ReturnType<typeof newUser>>, body: Record<string, unknown>) {
    const res = await initiatePaymentEndpoint.handler(asRequest(user, body) as any)
    return { status: res.status, json: (await res.json()) as any }
  }
  const orderOf = async (id: number) => (await payload.findByID({ collection: 'orders', id, depth: 0, overrideAccess: true })) as any
  /** What Paystack's success webhook does, then the real fulfilment. */
  async function pay(orderId: number) {
    await payload.update({ collection: 'orders', id: orderId, data: { status: 'success', paidAt: new Date().toISOString() }, overrideAccess: true })
    await fulfillOrder(payload, orderId)
  }
  const subOf = async (userId: number) => (await payload.find({ collection: 'subscriptions', where: { user: { equals: userId } }, depth: 0, limit: 5, sort: '-createdAt', overrideAccess: true })).docs[0] as any
  const offerFor = async (userId?: number, couponCode?: string) => buildOffer(payload, (await findPublishedCourseBySlug(payload, slug))!, userId, { couponCode })
  const callsTo = (path: string) => calls.filter((c) => c.path === path || c.path.startsWith(path))

  await t.test('a new learner is offered ₦3,000 + 7.5% VAT + the Paystack fee = ₦3,376, and can choose when to start', async () => {
    const u = await newUser()
    const offer = await offerFor(u.id)
    assert.equal(offer.tier, 'current')
    assert.equal(offer.scholarshipPlanId, current.id)
    assert.equal(offer.price, 3000)
    assert.deepEqual(offer.monthlyCharge, { price: 3000, vat: 225, vatRate: 0.075, fee: 151, total: 3376 })
    assert.deepEqual(offer.startOptions.map((o: any) => o.id), ['now', '2027-01', '2027-02', '2027-03'])
    assert.equal(offer.coupon, null)
    assert.equal(offer.priceLocked, false)
    assert.deepEqual(offer.standardCharge, { price: 100_000, vat: 7500, vatRate: 0.075, fee: 1739, total: 109_239 })
  })

  await t.test('checkout on the ₦3,000 plan charges ₦3,376 and records the breakdown', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack' })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    const order = await orderOf(r.json.data.orderId)
    assert.equal(order.amount, 3376)
    assert.equal(order.metadata.vat, 225)
    assert.equal(order.metadata.tier, 'current')
    const init = calls.filter((c) => c.path === '/transaction/initialize').at(-1)!
    assert.equal(init.body.amount, 337_600)
    assert.equal(init.body.plan, current.code)
    assert.deepEqual(init.body.channels, ['card'])
    await pay(order.id)
    const sub = await subOf(u.id)
    assert.equal(sub.priceLocked, true)
    assert.equal(sub.startsAt ?? null, null)
  })

  await t.test('the coupon: valid code shows ₦2,500 → ₦2,830; checkout holds a place, payment redeems it', async () => {
    const u = await newUser()
    const offer = await offerFor(u.id, ` ${code.toLowerCase()} `)
    assert.equal(offer.tier, 'coupon')
    assert.equal(offer.scholarshipPlanId, coupon.id)
    assert.equal(offer.monthlyCharge?.total, 2830)
    assert.equal(offer.coupon?.applied, true)
    assert.equal(offer.coupon?.remaining, 3)
    const r = await initiate(u, { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack', couponCode: code })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    const order = await orderOf(r.json.data.orderId)
    assert.equal(order.amount, 2830)
    assert.equal(order.metadata.vat, 187.5)
    const held = await db.execute(sql`SELECT status, order_id FROM coupon_redemptions WHERE coupon_id = ${Number(couponDoc.id)} AND user_id = ${u.id}`)
    assert.equal(held.rows[0]!.status, 'reserved')
    assert.equal(Number(held.rows[0]!.order_id), order.id)
    assert.equal((await offerFor(undefined, code)).coupon?.remaining, 2) // the held place is counted straight away
    await pay(order.id)
    const done = await db.execute(sql`SELECT status FROM coupon_redemptions WHERE coupon_id = ${Number(couponDoc.id)} AND user_id = ${u.id}`)
    assert.equal(done.rows[0]!.status, 'redeemed')
    const again = await offerFor(u.id, code) // a learner who joined now has a locked rate and no coupon is needed
    assert.equal(again.priceLocked, true)
    assert.equal(again.tier, 'coupon')
  })

  await t.test('the coupon price cannot be reached without a valid code', async () => {
    const u = await newUser()
    const before = calls.length
    for (const body of [
      { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack' },
      { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack', couponCode: 'WRONGCODE1' },
      { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack', couponCode: "x'; DROP TABLE users;--" },
    ]) {
      const r = await initiate(u, body)
      assert.equal(r.status, 400, JSON.stringify(r.json))
    }
    assert.equal(calls.slice(before).filter((c) => c.path === '/transaction/initialize').length, 0, 'no payment was started')
    // A code entered against the ₦3,000 plan does not discount it: the plan decides the price.
    const sneaky = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', couponCode: code })
    assert.equal((await orderOf(sneaky.json.data.orderId)).amount, 3376)
    const offer = await offerFor(u.id, 'NOTACODE99')
    assert.equal(offer.tier, 'current')
    assert.equal(offer.coupon?.applied, false)
    assert.match(offer.coupon?.message ?? '', /not valid/)
  })

  await t.test('the ₦2,000 legacy plan is never sold to a new learner, even with the window open', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'subscription', planId: String(legacy.id), paymentMethod: 'paystack' })
    assert.equal(r.status, 400)
    assert.match(r.json.error.message, /no longer available/)
    const s = await subscribeEndpoint.handler(asRequest(u, { planId: String(legacy.id) }) as any)
    assert.equal(s.status, 400)
    const c = await subscribeEndpoint.handler(asRequest(u, { planId: String(coupon.id) }) as any)
    assert.equal(c.status, 400, 'the second endpoint cannot be used to skip the coupon')
  })

  await t.test('existing learners keep ₦2,000 (₦2,031 on Paystack, no VAT) even with the window closed', async () => {
    const u = await newUser()
    // A learner who joined before: a lapsed subscription on the legacy plan with the rate locked.
    const old = await payload.create({ collection: 'subscriptions', data: { user: u.id, plan: legacy.id, course: courseId, status: 'expired', priceLocked: true, billing: 'card', currentPeriodStart: new Date(stamp - 60 * DAY).toISOString(), currentPeriodEnd: new Date(stamp - 20 * DAY).toISOString() } as any, overrideAccess: true })
    await payload.create({ collection: 'enrollments', data: { student: u.id, course: courseId, status: 'active', orderId: 'old', subscription: old.id } as any, overrideAccess: true })
    await setWindow(false)
    try {
      const offer = await offerFor(u.id, code) // even with a coupon code typed, their locked rate wins
      assert.equal(offer.priceLocked, true)
      assert.equal(offer.tier, 'legacy')
      assert.equal(offer.scholarshipPlanId, legacy.id)
      assert.equal(offer.price, 2000)
      assert.deepEqual(offer.monthlyCharge, { price: 2000, vat: 0, vatRate: 0, fee: 31, total: 2031 })
      assert.equal(offer.coupon?.applied, false)
      const r = await initiate(u, { type: 'subscription', planId: String(legacy.id), paymentMethod: 'paystack' })
      assert.equal(r.status, 201, JSON.stringify(r.json))
      const order = await orderOf(r.json.data.orderId)
      assert.equal(order.amount, 2031)
      assert.equal(order.metadata.vat, 0)
      assert.equal(order.metadata.tier, 'legacy')
      assert.equal(calls.filter((c) => c.path === '/transaction/initialize').at(-1)!.body.amount, 203_100)
      // They cannot move themselves onto a dearer plan or the coupon plan either.
      assert.equal((await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack' })).status, 400)
      assert.equal((await initiate(u, { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack', couponCode: code })).status, 400)
    } finally {
      await setWindow(true)
    }
  })

  await t.test('a new learner cannot buy any scholarship plan once the window has closed', async () => {
    await setWindow(false)
    try {
      const u = await newUser()
      for (const plan of [current, coupon, legacy]) assert.equal((await initiate(u, { type: 'subscription', planId: String(plan.id), paymentMethod: 'paystack', couponCode: code })).status, 400)
      const offer = await offerFor(u.id, code)
      assert.equal(offer.scholarshipPlanId, null)
      assert.equal(offer.billing, 'once')
      assert.equal(offer.coupon?.applied, false)
      // The standard plan still works, with VAT: ₦40,000 → ₦43,757.
      const std = await initiate(u, { type: 'subscription', planId: String(standard.id), paymentMethod: 'paystack' })
      assert.equal(std.status, 201, JSON.stringify(std.json))
      assert.equal((await orderOf(std.json.data.orderId)).amount, 43_757)
    } finally {
      await setWindow(true)
    }
  })

  await t.test('a one-off programme payment carries VAT: ₦100,000 → ₦109,239, and starts immediately', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'course', courseId: String(courseId), paymentMethod: 'paystack' })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    const order = await orderOf(r.json.data.orderId)
    assert.equal(order.amount, 109_239)
    assert.equal(order.metadata.vat, 7500)
    const later = await initiate(u, { type: 'course', courseId: String(courseId), paymentMethod: 'paystack', startMonth: '2027-02' })
    assert.equal(later.status, 400)
  })

  let marchLearner!: Awaited<ReturnType<typeof newUser>>
  await t.test('card + March start: pays ₦3,376 now as a plain card charge; Paystack billing is set up for when month two is due', async () => {
    marchLearner = await newUser()
    const r = await initiate(marchLearner, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: '2027-03' })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    const order = await orderOf(r.json.data.orderId)
    assert.equal(order.amount, 3376)
    assert.equal(order.metadata.startsAt, '2027-02-28T23:00:00.000Z')
    assert.equal(order.metadata.deferredCard, true)
    const init = calls.filter((c) => c.path === '/transaction/initialize').at(-1)!
    assert.equal(init.body.plan, undefined, 'no Paystack plan on the first payment, so it does not start billing monthly from today')
    assert.deepEqual(init.body.channels, ['card'])
    await pay(order.id)
    const sub = await subOf(marchLearner.id)
    assert.equal(sub.startsAt, '2027-02-28T23:00:00.000Z')
    assert.equal(sub.currentPeriodStart, '2027-02-28T23:00:00.000Z')
    assert.equal(sub.currentPeriodEnd, '2027-03-30T23:00:00.000Z')
    assert.match(sub.paystackSubscriptionCode, /^SUB_/)
    assert.match(sub.paystackEmailToken, /^tok_/, 'the cancel token is saved, so the learner can cancel from their dashboard')
    const created = callsTo('/subscription').filter((c) => c.method === 'POST')
    const mine = created.at(-1)!
    assert.equal(mine.body.plan, current.code)
    assert.equal(mine.body.authorization, `AUTH_${order.reference}`)
    assert.equal(mine.body.customer, `CUS_${order.reference}`)
    assert.equal(mine.body.start_date, '2027-03-30T23:00:00.000Z', 'first Paystack charge is when the second month is due')
  })

  await t.test('until March: no access, a clear message; the programme and bonus courses are on their list; fulfilment and scheduling are safe to repeat', async () => {
    await assert.rejects(requireCourseAccess(payload, marchLearner.id, courseId), /opens on 1 March 2027/)
    const enrolled = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: marchLearner.id } }, { course: { equals: courseId } }] }, depth: 0, overrideAccess: true })
    assert.equal(enrolled.totalDocs, 1)
    const before = callsTo('/subscription').filter((c) => c.method === 'POST').length
    const sub = await subOf(marchLearner.id)
    assert.equal(await scheduleDeferredBilling(payload, Number(sub.id)), 'already_linked')
    const order = (await payload.find({ collection: 'orders', where: { user: { equals: marchLearner.id } }, depth: 0, overrideAccess: true })).docs[0] as any
    await fulfillOrder(payload, order.id)
    assert.equal(callsTo('/subscription').filter((c) => c.method === 'POST').length, before, 'no second Paystack subscription')
    assert.equal((await payload.find({ collection: 'subscriptions', where: { user: { equals: marchLearner.id } }, depth: 0, overrideAccess: true })).totalDocs, 1)
  })

  await t.test('a later start anchors the 12-week plan to the opening day, not the day they paid', async () => {
    const enrolment = (await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: marchLearner.id } }, { course: { equals: courseId } }] }, depth: 0, overrideAccess: true })).docs[0] as any
    assert.equal(enrolment.planStartedAt, '2027-02-28T23:00:00.000Z', 'Lagos midnight, 1 March 2027 (a Monday)')
  })

  await t.test('start now (card, March start): opens today, moves the paid month and the Paystack schedule to today, keeps the locked price', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: '2027-03' })
    const order = await orderOf(r.json.data.orderId)
    await pay(order.id)
    const before = await subOf(u.id)
    assert.match(before.paystackSubscriptionCode, /^SUB_/)
    await assert.rejects(requireCourseAccess(payload, u.id, courseId), /opens on 1 March 2027/)
    const calls0 = calls.length
    const t0 = Date.now()
    const result = await startProgrammeNow(payload, { subscriptionId: Number(before.id), userId: u.id })
    assert.equal(result.started, true)
    const after = await subOf(u.id)
    // Access is open now.
    assert.ok(Math.abs(Date.parse(after.startsAt) - t0) < 60_000, 'the start date is now')
    await requireCourseAccess(payload, u.id, courseId)
    // The paid month runs from today, so the next payment falls a month from today.
    assert.equal(Date.parse(after.currentPeriodEnd) - Date.parse(after.currentPeriodStart), 30 * 86_400_000)
    assert.equal(after.currentPeriodStart, after.startsAt)
    // Paystack: the old schedule was switched off and a new one set up for the new date.
    const mine = calls.slice(calls0)
    const disabled = mine.find((c) => c.path === '/subscription/disable')!
    assert.equal(disabled.body.code, before.paystackSubscriptionCode)
    assert.equal(disabled.body.token, before.paystackEmailToken)
    const created = mine.find((c) => c.method === 'POST' && c.path === '/subscription')!
    assert.equal(created.body.start_date, after.currentPeriodEnd, 'first automatic charge is one month from today')
    assert.notEqual(after.paystackSubscriptionCode, before.paystackSubscriptionCode)
    assert.match(after.paystackSubscriptionCode, /^SUB_/)
    assert.equal((result as any).billingRescheduled, true)
    // The locked price and the plan are untouched; the guided plan starts today.
    assert.equal(after.priceLocked, before.priceLocked)
    assert.equal(String((after.plan as any)?.id ?? after.plan), String((before.plan as any)?.id ?? before.plan))
    const enrolment = (await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: u.id } }, { course: { equals: courseId } }] }, depth: 0, overrideAccess: true })).docs[0] as any
    assert.equal(enrolment.planStartedAt, new Date(planDayStart(t0)).toISOString())
  })

  await t.test('start now twice does nothing the second time: no second Paystack call, no change', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: '2027-02' })
    await pay((await orderOf(r.json.data.orderId)).id)
    const sub = await subOf(u.id)
    await startProgrammeNow(payload, { subscriptionId: Number(sub.id), userId: u.id })
    const once = await subOf(u.id)
    const calls1 = calls.length
    const again = await startProgrammeNow(payload, { subscriptionId: Number(sub.id), userId: u.id })
    assert.deepEqual({ started: again.started, reason: (again as any).reason }, { started: false, reason: 'already_started' })
    assert.equal(calls.length, calls1, 'no Paystack calls')
    const twice = await subOf(u.id)
    assert.equal(twice.startsAt, once.startsAt)
    assert.equal(twice.currentPeriodEnd, once.currentPeriodEnd)
    assert.equal(twice.paystackSubscriptionCode, once.paystackSubscriptionCode)
  })

  await t.test('start now by bank transfer: moves the dates, and never touches Paystack', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'bank_transfer', startMonth: '2027-02' })
    await pay((await orderOf(r.json.data.orderId)).id)
    const before = await subOf(u.id)
    assert.equal(before.billing, 'manual')
    const calls0 = calls.length
    const result = await startProgrammeNow(payload, { subscriptionId: Number(before.id), userId: u.id })
    assert.equal(result.started, true)
    const after = await subOf(u.id)
    assert.ok(Date.parse(after.startsAt) < Date.parse(before.startsAt))
    assert.equal(Date.parse(after.currentPeriodEnd) - Date.parse(after.startsAt), 30 * 86_400_000)
    assert.equal(calls.slice(calls0).filter((c) => c.path.startsWith('/subscription')).length, 0, 'no Paystack subscription calls for a month-by-month plan')
    await requireCourseAccess(payload, u.id, courseId)
  })

  await t.test('start now: if Paystack cannot switch the old schedule off, nothing changes and trying again works', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: '2027-03' })
    await pay((await orderOf(r.json.data.orderId)).id)
    const before = await subOf(u.id)
    failDisable = true
    await assert.rejects(startProgrammeNow(payload, { subscriptionId: Number(before.id), userId: u.id }), /nothing has changed/i)
    failDisable = false
    const unchanged = await subOf(u.id)
    assert.equal(unchanged.startsAt, before.startsAt)
    assert.equal(unchanged.currentPeriodEnd, before.currentPeriodEnd)
    assert.equal(unchanged.paystackSubscriptionCode, before.paystackSubscriptionCode)
    await assert.rejects(requireCourseAccess(payload, u.id, courseId), /opens on 1 March 2027/)
    assert.equal((await startProgrammeNow(payload, { subscriptionId: Number(before.id), userId: u.id })).started, true)
  })

  await t.test('start now: only the owner can do it, and a plan that is not active cannot', async () => {
    const owner = await newUser()
    const other = await newUser()
    const r = await initiate(owner, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: '2027-03' })
    await pay((await orderOf(r.json.data.orderId)).id)
    const sub = await subOf(owner.id)
    await assert.rejects(startProgrammeNow(payload, { subscriptionId: Number(sub.id), userId: other.id }), /No subscription found/)
    await payload.update({ collection: 'subscriptions', id: sub.id, data: { status: 'cancelled' }, overrideAccess: true })
    await assert.rejects(startProgrammeNow(payload, { subscriptionId: Number(sub.id), userId: owner.id }), /not active/)
  })

  await t.test('a failed first attempt to schedule billing is retried by the job and then succeeds exactly once', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: '2027-01' })
    const order = await orderOf(r.json.data.orderId)
    // Paystack's subscription endpoint fails at first.
    const realFetchWrapped = globalThis.fetch
    let failing = true
    globalThis.fetch = (async (input: any, init?: any) => {
      if (failing && String(input).endsWith('/subscription') && init?.method === 'POST') return new Response(JSON.stringify({ status: false, message: 'temporarily down' }), { status: 500 })
      return realFetchWrapped(input, init)
    }) as typeof fetch
    await pay(order.id)
    let sub = await subOf(u.id)
    assert.equal(sub.paystackSubscriptionCode ?? null, null, 'not linked yet, but the learner is enrolled and the order fulfilled')
    assert.ok((await orderOf(order.id)).fulfilledAt)
    failing = false
    const { scheduleAllPendingDeferredBilling } = await import('./deferred-billing.js')
    await scheduleAllPendingDeferredBilling(payload)
    sub = await subOf(u.id)
    assert.match(sub.paystackSubscriptionCode, /^SUB_/)
    const before = callsTo('/subscription').filter((c) => c.method === 'POST').length
    await scheduleAllPendingDeferredBilling(payload)
    assert.equal(callsTo('/subscription').filter((c) => c.method === 'POST').length, before)
    globalThis.fetch = realFetchWrapped
  })

  await t.test('a card that cannot be charged again falls back to paying month by month', async () => {
    const u = await newUser()
    reusableCard = false
    try {
      const r = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: '2027-02' })
      const before = callsTo('/subscription').filter((c) => c.method === 'POST').length
      await pay((await orderOf(r.json.data.orderId)).id)
      const sub = await subOf(u.id)
      assert.equal(sub.billing, 'manual')
      assert.equal(sub.paystackSubscriptionCode ?? null, null)
      assert.equal(callsTo('/subscription').filter((c) => c.method === 'POST').length, before)
    } finally {
      reusableCard = true
    }
  })

  await t.test('bank transfer + February start: no Paystack subscription; the paid month runs from 1 February', async () => {
    const u = await newUser()
    const r = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'bank_transfer', startMonth: '2027-02' })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    const order = await orderOf(r.json.data.orderId)
    assert.equal(order.amount, 3376)
    assert.equal(order.metadata.deferredCard, undefined)
    const init = calls.filter((c) => c.path === '/transaction/initialize').at(-1)!
    assert.equal(init.body.plan, undefined)
    const before = callsTo('/subscription').filter((c) => c.method === 'POST').length
    await pay(order.id)
    const sub = await subOf(u.id)
    assert.equal(sub.billing, 'manual')
    assert.equal(sub.startsAt, '2027-01-31T23:00:00.000Z')
    assert.equal(sub.currentPeriodEnd, '2027-03-02T23:00:00.000Z')
    assert.equal(callsTo('/subscription').filter((c) => c.method === 'POST').length, before)
    await assert.rejects(requireCourseAccess(payload, u.id, courseId), /opens on 1 February 2027/)
  })

  await t.test('"Immediately" starts at once; a start date that is not on offer is refused', async () => {
    const u = await newUser()
    const now = await initiate(u, { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: 'now' })
    assert.equal(now.status, 201, JSON.stringify(now.json))
    assert.equal((await orderOf(now.json.data.orderId)).metadata.startsAt, undefined)
    for (const bad of ['2027-05', '2026-12', '2027-02-15T00:00:00Z', 'tomorrow']) {
      const r = await initiate(await newUser(), { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: bad })
      assert.equal(r.status, 400, bad)
    }
    // Owner-configured dates replace the defaults.
    await payload.updateGlobal({ slug: 'scholarship-window', data: { startOptions: [{ startsAt: '2027-02-08T00:00:00.000Z', label: 'February cohort', enabled: true }] } as any, overrideAccess: true, context: { skipPlanSync: true } })
    const offer = await offerFor(u.id)
    assert.deepEqual(offer.startOptions.map((o: any) => [o.id, o.label]), [['now', 'Immediately'], ['2027-02', 'February cohort']])
    assert.equal((await initiate(await newUser(), { type: 'subscription', planId: String(current.id), paymentMethod: 'paystack', startMonth: '2027-03' })).status, 400)
    assert.equal((await initiate(await newUser(), { type: 'subscription', planId: String(current.id), paymentMethod: 'bank_transfer', startMonth: '2027-02' })).status, 201)
    await payload.updateGlobal({ slug: 'scholarship-window', data: { startOptions: [] } as any, overrideAccess: true, context: { skipPlanSync: true } })
  })

  await t.test('if Paystack is down the coupon place goes straight back', async () => {
    const u = await newUser()
    failInitialize = true
    try {
      const r = await initiate(u, { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack', couponCode: code })
      assert.ok(r.status >= 400)
    } finally {
      failInitialize = false
    }
    const row = await db.execute(sql`SELECT status FROM coupon_redemptions WHERE coupon_id = ${Number(couponDoc.id)} AND user_id = ${u.id}`)
    assert.equal(row.rows[0]!.status, 'released')
    const retry = await initiate(u, { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack', couponCode: code })
    assert.equal(retry.status, 201, JSON.stringify(retry.json))
  })

  await t.test('the limit holds end to end: with 3 places, the 4th learner is told the coupon is sold out', async () => {
    // Places used so far: the learner who paid, and the retry holder above. One more is free.
    const u3 = await newUser()
    assert.equal((await initiate(u3, { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack', couponCode: code })).status, 201)
    const u4 = await newUser()
    const r = await initiate(u4, { type: 'subscription', planId: String(coupon.id), paymentMethod: 'paystack', couponCode: code })
    assert.equal(r.status, 400)
    assert.match(r.json.error.message, /places have been taken/)
    const offer = await offerFor(u4.id, code)
    assert.equal(offer.tier, 'current')
    assert.equal(offer.coupon?.applied, false)
    assert.match(offer.coupon?.message ?? '', /places have been taken/)
    // Unpaid holds that expire give their places back.
    await db.execute(sql`UPDATE coupon_redemptions SET reserved_until = now() - interval '1 hour' WHERE coupon_id = ${Number(couponDoc.id)} AND status = 'reserved'`)
    assert.ok((await releaseExpiredReservations(payload)) >= 2)
    assert.equal((await offerFor(u4.id, code)).coupon?.applied, true)
  })

  await t.test('a programme cannot have two active plans of the same scholarship tier', async () => {
    await assert.rejects(
      payload.create({ collection: 'plans', data: { name: 'dup', course: courseId, price: 3000, interval: 'monthly', kind: 'scholarship', scholarshipTier: 'current', paystackPlanCode: 'PLN_dup', isActive: true } as any, overrideAccess: true }),
      /already has an active current scholarship plan/,
    )
    await assert.rejects(
      payload.create({ collection: 'plans', data: { name: 'no tier', course: courseId, price: 3000, interval: 'monthly', kind: 'scholarship', paystackPlanCode: 'PLN_nt', isActive: true } as any, overrideAccess: true }),
      /Scholarship tier/,
    )
  })

  globalThis.fetch = realFetch
  after(() => setTimeout(() => process.exit(0), 200))
})
