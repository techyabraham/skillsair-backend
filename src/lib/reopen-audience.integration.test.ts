/**
 * "The scholarship is open again": who actually gets the email through the real lifecycle engine
 * (live mode, real consent/suppression/cap rules), with only the email provider faked.
 * Needs DATABASE_URI, REDIS_URL, JWT_SECRET. Skipped without DATABASE_URI.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from '@payloadcms/db-postgres'

// These scenarios cover the VAT-on pricing (₦3,376 etc.). VAT is off by default now, so switch it on for this suite;
// admin-set-fee.integration.test.ts covers the default (no VAT).
process.env.VAT_RATE = '0.075'

const enabled = Boolean(process.env.DATABASE_URI)

test('reopened scholarship email: who gets it (real engine, live, fake Resend)', { skip: !enabled && 'DATABASE_URI not set' }, async (t) => {
  process.env.LIFECYCLE_DRY_RUN = 'false'
  process.env.LIFECYCLE_LIVE_TRACKS = 'A'
  process.env.LIFECYCLE_MAX_MARKETING_PER_RUN = '500'
  process.env.RESEND_API_KEY ??= 're_test'
  const { getPayload } = await import('payload')
  const { default: config } = await import('../../payload.config.js')
  const { runLifecycle } = await import('./lifecycle/engine.js')
  const { resetFeaturedCouponCache } = await import('./coupons.js')
  const payload = await getPayload({ config })
  const db = (payload.db as unknown as { drizzle: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Array<Record<string, any>> }> } }).drizzle
  const DAY = 86_400_000
  const HOUR = 3_600_000
  const uid = Date.now() // makes emails and codes unique per run
  // Pin the clock to a Saturday, 10:00 Lagos (UTC+1), so the sending-hours rules are tested rather than
  // depending on when the test happens to run. The owner reopens the scholarship at 09:50 that morning.
  const realNow = Date.now
  const startReal = realNow()
  let saturday = new Date(startReal + 2 * DAY)
  while (new Date(saturday.getTime() + HOUR).getUTCDay() !== 6) saturday = new Date(saturday.getTime() + DAY)
  const stamp = Date.UTC(saturday.getUTCFullYear(), saturday.getUTCMonth(), saturday.getUTCDate(), 9, 0, 0) // 10:00 Lagos
  Date.now = () => stamp + (realNow() - startReal)
  const at = (days: number, lagosHour: number, minute = 0) => stamp + days * DAY + (lagosHour - 10) * HOUR + minute * 60_000

  /* ---------- fake Resend ---------- */
  const sent: Array<{ to: string; subject: string; html: string; text: string }> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(typeof input === 'string' ? input : input.url ?? input)
    if (!url.startsWith('https://api.resend.com')) return realFetch(input, init)
    const body = JSON.parse(String(init.body))
    sent.push({ to: Array.isArray(body.to) ? body.to[0] : body.to, subject: body.subject, html: body.html ?? '', text: body.text ?? '' })
    return new Response(JSON.stringify({ id: `re_${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const w1To = () => sent.filter((mail) => /open again/.test(mail.subject) && mail.to.includes(`-${uid}-`)).map((mail) => mail.to).sort()

  /* ---------- a programme with the new plans, a coupon, and a window that has just reopened ---------- */
  const course = await payload.create({ collection: 'courses', data: { title: `Reopen ${uid}`, slug: `reopen-${uid}`, level: 'beginner', status: 'published', price: 3000, standardPrice: 100_000, standardMonthlyPrice: 40_000 } as any, overrideAccess: true })
  const courseId = Number(course.id)
  for (const [tier, price] of [['current', 3000], ['coupon', 2500]] as const) {
    await payload.create({ collection: 'plans', data: { name: tier, course: courseId, price, interval: 'monthly', kind: 'scholarship', scholarshipTier: tier, paystackPlanCode: `PLN_${tier}_${uid}`, isActive: true } as any, overrideAccess: true })
  }
  const code = `REOPEN${uid}`
  await payload.create({ collection: 'scholarship-coupons', data: { code, price: 2500, isActive: true, maxRedemptions: 100, startsAt: new Date(stamp - DAY).toISOString(), endsAt: new Date(stamp + 5 * DAY).toISOString() }, overrideAccess: true, context: { skipPlanSync: true } })
  // Other suites share this database; only this test's coupon may be live.
  await db.execute(sql`UPDATE scholarship_coupons SET is_active = false WHERE code <> ${code}`)
  // The owner has just reopened it: opens now, closes in 8 days.
  await payload.updateGlobal({ slug: 'scholarship-window', data: { couponsEnabled: true, isOpen: true, opensAt: new Date(stamp - 10 * 60_000).toISOString(), closesAt: new Date(stamp + 8 * DAY).toISOString(), startOptions: [] } as any, overrideAccess: true, context: { skipPlanSync: true } })

  /* ---------- the audience ---------- */
  let n = 0
  const email = (tag: string) => `${tag}-${uid}-${++n}@test.local`
  async function lead(tag: string, data: Record<string, unknown> = {}, ageDays = 20) {
    const doc = await payload.create({
      collection: 'leads',
      data: { firstName: tag, email: email(tag), phone: '+2348012345678', course: courseId, status: 'new', marketingConsent: true, marketingConsentAt: new Date(stamp - 30 * DAY).toISOString(), ...data } as any,
      overrideAccess: true,
    })
    await db.execute(sql`UPDATE leads SET created_at = ${new Date(stamp - ageDays * DAY).toISOString()}::timestamptz WHERE id = ${Number(doc.id)}`)
    return doc as any
  }
  // 'default' = never chose (on the list until they opt out), 'opted_in' = ticked marketing, 'opted_out', 'offers_off' = opted in, then turned offers off.
  async function leadWithAccount(tag: string, mode: 'default' | 'opted_in' | 'opted_out' | 'offers_off') {
    const mail = email(tag)
    const user = await payload.create({
      collection: 'users',
      data: { email: mail, password: 'Test-pass-12345!', firstName: tag, lastName: 'Acct', phone: '+2348012345678', role: 'student', isStudent: true, ...(mode === 'opted_in' ? { marketingConsent: 'opted_in', lifecycle: { emailPrefs: { offers: true, learningReminders: true } } } : {}), ...(mode === 'offers_off' ? { marketingConsent: 'opted_in', lifecycle: { emailPrefs: { offers: false, learningReminders: true } } } : {}), ...(mode === 'opted_out' ? { marketingConsent: 'opted_out' } : {}) } as any,
      overrideAccess: true,
    })
    const doc = await payload.create({ collection: 'leads', data: { firstName: tag, email: mail, phone: '+2348012345678', course: courseId, status: 'account_created', user: user.id, marketingConsent: mode === 'opted_in', marketingConsentAt: new Date(stamp - 30 * DAY).toISOString() } as any, overrideAccess: true })
    await db.execute(sql`UPDATE leads SET created_at = ${new Date(stamp - 20 * DAY).toISOString()}::timestamptz WHERE id = ${Number(doc.id)}`)
    await db.execute(sql`UPDATE users SET created_at = ${new Date(stamp - 20 * DAY).toISOString()}::timestamptz WHERE id = ${Number(user.id)}`)
    return { mail, user, lead: doc as any }
  }

  const applied = await lead('applied')                                              // applied earlier, consented
  const waitlist = await lead('waitlist', { waitlist: true })                        // joined the waitlist
  const withAccount = await leadWithAccount('account', 'opted_in')                   // registered, never paid, ticked marketing
  const accountDefault = await leadWithAccount('acctdefault', 'default')              // registered, never paid, never chose: on the list by default
  const neverTicked = await lead('neverticked', { marketingConsent: false })         // never ticked marketing: on the list by default until they opt out
  const optedOut = await lead('optedout', { optedOutAt: new Date(stamp - 3 * DAY).toISOString() })
  const bounced = await lead('bounced', { emailSuppressed: 'bounced' })
  const accountOptedOut = await leadWithAccount('acctoptedout', 'opted_out')         // registered, opted out
  const accountOffersOff = await leadWithAccount('acctoffersoff', 'offers_off')       // registered, turned offers off
  const paid = await lead('paid', { status: 'paid' })                                // already enrolled
  const lost = await lead('lost', { status: 'lost' })
  const tooNew = await lead('toonew', {}, 0)                                         // applied AFTER the window reopened

  resetFeaturedCouponCache()

  await t.test('it does not go out at night or on a Sunday: the engine waits for sending hours (8am to 8pm Lagos, never Sunday)', async () => {
    const night = await runLifecycle(payload, at(0, 21)) // Saturday 9pm
    assert.equal(w1To().length, 0)
    assert.ok((night.deferredReasons.quiet_hours ?? 0) >= 3, JSON.stringify(night.deferredReasons))
    const sunday = await runLifecycle(payload, at(1, 10)) // Sunday 10am
    assert.equal(w1To().length, 0)
    assert.ok((sunday.deferredReasons.sunday ?? 0) >= 3, JSON.stringify(sunday.deferredReasons))
  })

  await t.test('on Monday morning everyone eligible gets it: leads, waitlist, and registered-but-unpaid accounts, including people who never ticked marketing', async () => {
    const summary = await runLifecycle(payload, at(2, 8, 5)) // Monday 08:05
    assert.equal(summary.dryRun, false)
    assert.deepEqual(w1To(), [applied.email, waitlist.email, withAccount.mail, accountDefault.mail, neverTicked.email].sort())
  })

  await t.test('nobody else: opted out, offers turned off, bounced, already paid, lost, or applied after it reopened', () => {
    const everyone = new Set(sent.map((mail) => mail.to))
    for (const person of [optedOut, bounced, accountOptedOut.lead, accountOffersOff.lead, paid, lost, tooNew]) {
      const subjects = sent.filter((mail) => mail.to === person.email).map((mail) => mail.subject)
      console.log('   ', person.email.split('-')[0], '→', subjects.length ? subjects.join(' | ') : '(nothing)')
      assert.ok(!subjects.some((subject) => /open again/.test(subject)), `${person.email} must not get the reopening email`)
    }
    // Nothing marketing at all for people who opted out, bounced, paid or were lost.
    for (const person of [optedOut, bounced, paid, lost]) {
      const marketing = sent.filter((mail) => mail.to === person.email && /unsubscribe/i.test(mail.text + mail.html))
      assert.equal(marketing.length, 0, `${person.email} gets no marketing email`)
    }
    assert.ok(everyone.size > 0)
  })

  await t.test('the email says what is new: the scholarship is open again, VAT, start dates, and the live coupon with a link that applies it', () => {
    const mail = sent.find((m) => m.to === applied.email && /open again/.test(m.subject))!
    assert.match(mail.text, /Access Scholarship is open again/)
    assert.match(mail.text, /₦3,000 a month, plus 7\.5% VAT and the Paystack fee \(₦3,376 in all\)/)
    assert.match(mail.text, /choose January 2027, February 2027 or March 2027 as your start date/)
    assert.match(mail.text, new RegExp(`${code}`))
    assert.match(mail.text, /₦2,500 a month \(plus the charges shown at checkout\)/)
    assert.match(mail.html, new RegExp(`/r/[A-Za-z0-9]+\\?coupon=${code}`))
  })

  await t.test('running again does not email anyone twice', async () => {
    const before = sent.length
    await runLifecycle(payload, at(2, 9, 5))
    assert.equal(w1To().length, 5)
    assert.equal(sent.filter((mail) => /open again/.test(mail.subject) && mail.to.includes(`-${uid}-`)).length, 5)
    assert.ok(sent.length >= before)
  })

  await t.test('with the coupon sold out, the email no longer mentions it', async () => {
    await payload.update({ collection: 'scholarship-coupons', where: { code: { equals: code } }, data: { isActive: false }, overrideAccess: true, context: { skipPlanSync: true } })
    resetFeaturedCouponCache()
    const later = await lead('latecomer', {}, 20)
    await runLifecycle(payload, at(2, 10, 5))
    const mail = sent.find((m) => m.to === later.email && /open again/.test(m.subject))!
    assert.ok(mail, 'a lead added later is still told while the window is open')
    assert.ok(!new RegExp(code).test(mail.text))
    assert.ok(!/coupon/i.test(mail.text))
  })

  await t.test('the hourly sending limit spreads a big audience over several runs, in full, without repeats', async () => {
    process.env.LIFECYCLE_MAX_MARKETING_PER_RUN = '2'
    const batch = await Promise.all([1, 2, 3, 4, 5].map((i) => lead(`batch${i}`)))
    const wanted = new Set(batch.map((l) => l.email))
    const got = () => new Set(sent.filter((m) => wanted.has(m.to) && /open again/.test(m.subject)).map((m) => m.to))
    await runLifecycle(payload, at(2, 11, 5))
    assert.equal(got().size, 2, 'only 2 in the first hour')
    await runLifecycle(payload, at(2, 12, 5))
    assert.equal(got().size, 4)
    await runLifecycle(payload, at(2, 13, 5))
    assert.equal(got().size, 5, 'everyone is reached, a few at a time')
    await runLifecycle(payload, at(2, 14, 5))
    assert.equal(sent.filter((m) => wanted.has(m.to) && /open again/.test(m.subject)).length, 5, 'and nobody twice')
    process.env.LIFECYCLE_MAX_MARKETING_PER_RUN = '500'
  })

  await t.test('while the lifecycle is in dry-run, nothing is sent', async () => {
    process.env.LIFECYCLE_DRY_RUN = 'true'
    const dry = await lead('dryrun')
    const before = sent.length
    const summary = await runLifecycle(payload, at(2, 15, 5))
    assert.equal(summary.dryRun, true)
    assert.equal(sent.length, before)
    assert.ok(!sent.some((m) => m.to === dry.email))
    process.env.LIFECYCLE_DRY_RUN = 'false'
  })

  globalThis.fetch = realFetch
  Date.now = realNow
  after(() => setTimeout(() => process.exit(0), 200))
})
