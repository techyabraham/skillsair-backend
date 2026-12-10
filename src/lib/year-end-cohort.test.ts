import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decidePlanAccess, WINDOW_CLOSED_MESSAGE } from './subscription-guards.js'
import { notStartedYet, subscriptionGivesAccess } from './billing.js'
import { normalizeCouponCode, couponWindowFailure } from './coupons.js'
import { computeStages } from './lifecycle/stage.js'
import { DAY, HOUR } from './lifecycle/timing.js'
import type { PersonSnapshot, WindowState } from './lifecycle/types.js'
import { LIFECYCLE_TEMPLATES, SAMPLE } from '../emails/lifecycle/index.js'

const at = (iso: string) => Date.parse(iso)
const links = { preferencesUrl: 'https://skillsair.com/email-preferences?token=t', unsubscribeUrl: 'https://skillsair.com/email-preferences?token=t' }

/* ---------- who may start which plan ---------- */
const none = { locked: false, tier: null } as const

test('a new learner with the window open can start current (₦3,000) and coupon (₦2,500), never legacy (₦2,000)', () => {
  assert.deepEqual(decidePlanAccess({ tier: 'current', windowOpen: true, lock: none }), { allowed: true, viaLock: false, tier: 'current' })
  assert.deepEqual(decidePlanAccess({ tier: 'coupon', windowOpen: true, lock: none }), { allowed: true, viaLock: false, tier: 'coupon' })
  const legacy = decidePlanAccess({ tier: 'legacy', windowOpen: true, lock: none })
  assert.equal(legacy.allowed, false)
})

test('with the window closed a new learner can start none of the scholarship plans', () => {
  for (const tier of ['current', 'coupon'] as const) {
    assert.deepEqual(decidePlanAccess({ tier, windowOpen: false, lock: none }), { allowed: false, message: WINDOW_CLOSED_MESSAGE })
  }
  assert.equal(decidePlanAccess({ tier: 'legacy', windowOpen: false, lock: none }).allowed, false)
})

test('existing learners keep ₦2,000 even with the window closed, and can only start the legacy plan', () => {
  const lock = { locked: true, tier: 'legacy' } as const
  for (const windowOpen of [true, false]) {
    assert.deepEqual(decidePlanAccess({ tier: 'legacy', windowOpen, lock }), { allowed: true, viaLock: true, tier: 'legacy' })
    assert.equal(decidePlanAccess({ tier: 'current', windowOpen, lock }).allowed, false)
    assert.equal(decidePlanAccess({ tier: 'coupon', windowOpen, lock }).allowed, false)
  }
})

test('a locked ₦3,000 learner and a locked coupon learner each keep only their own plan', () => {
  assert.equal(decidePlanAccess({ tier: 'current', windowOpen: false, lock: { locked: true, tier: 'current' } }).allowed, true)
  assert.equal(decidePlanAccess({ tier: 'coupon', windowOpen: false, lock: { locked: true, tier: 'current' } }).allowed, false)
  const coupon = decidePlanAccess({ tier: 'coupon', windowOpen: false, lock: { locked: true, tier: 'coupon' } })
  assert.deepEqual(coupon, { allowed: true, viaLock: true, tier: 'coupon' }) // restart at ₦2,500: no new code needed
})

test('standard plans have no restriction here', () => {
  for (const windowOpen of [true, false]) assert.equal(decidePlanAccess({ tier: 'standard', windowOpen, lock: none }).allowed, true)
})

/* ---------- a later start: no access before it ---------- */
const now = at('2026-12-02T12:00:00Z')
const paidMonth = { status: 'active', billing: 'card', currentPeriodEnd: new Date(at('2027-03-31T00:00:00Z')).toISOString() }

test('a subscription that opens later gives no access until then, then behaves as normal', () => {
  const march = { ...paidMonth, startsAt: '2027-02-28T23:00:00.000Z' }
  assert.equal(notStartedYet(march, now), true)
  assert.equal(subscriptionGivesAccess(march, now), false)
  assert.equal(subscriptionGivesAccess(march, at('2027-02-28T22:59:00Z')), false)
  assert.equal(notStartedYet(march, at('2027-03-01T00:00:00Z')), false)
  assert.equal(subscriptionGivesAccess(march, at('2027-03-01T00:00:00Z')), true)
})

test('starting immediately, or with no start date recorded, is unchanged', () => {
  assert.equal(subscriptionGivesAccess({ ...paidMonth }, now), true)
  assert.equal(subscriptionGivesAccess({ ...paidMonth, startsAt: null }, now), true)
  assert.equal(notStartedYet(null, now), false)
})

/* ---------- the coupon code ---------- */
test('coupon codes are trimmed and upper-cased, and junk is rejected', () => {
  assert.equal(normalizeCouponCode('  start2500 '), 'START2500')
  assert.equal(normalizeCouponCode('year-end_26'), 'YEAR-END_26')
  for (const bad of ['', 'abc', 'a'.repeat(33), 'has space', "x'; DROP", 'naïve1', 42, null, undefined, {}]) assert.equal(normalizeCouponCode(bad), null, String(bad))
})

test('a coupon works only inside its dates and while switched on', () => {
  const coupon = { isActive: true, startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-31T23:59:00Z' }
  assert.equal(couponWindowFailure(coupon, now), null)
  assert.equal(couponWindowFailure({ ...coupon, isActive: false }, now), 'inactive')
  assert.equal(couponWindowFailure(coupon, at('2026-11-30T00:00:00Z')), 'not_started')
  assert.equal(couponWindowFailure(coupon, at('2026-12-31T23:59:00Z')), 'ended') // the end instant itself is over
  assert.equal(couponWindowFailure(coupon, at('2027-01-05T00:00:00Z')), 'ended')
})

/* ---------- lifecycle: no "you haven't started" nudges before a chosen start ---------- */
const openWindow: WindowState = { open: true, opensAt: at('2026-12-01T00:00:00+01:00'), closesAt: at('2026-12-31T23:59:00+01:00'), lastClosedAt: null }
function learner(startsAt: number | null, paidAtMs = now): PersonSnapshot {
  return {
    key: 'user:1', kind: 'user', id: 1, createdAt: paidAtMs - DAY, email: 'a@b.c', phone: null, emailSuppressed: false, marketingEmailAllowed: true,
    marketingWhatsAppAllowed: true, learningReminders: true, sunsetAt: null, lastEngagedAt: paidAtMs, lastLearningAt: null, lead: null,
    orders: [{ id: 1, type: 'subscription', status: 'success', courseId: 3, createdAt: paidAtMs }],
    subscriptions: [{ id: 9, courseId: 3, status: 'active', lastFailedAt: null, currentPeriodEnd: (startsAt ?? paidAtMs) + 30 * DAY, startsAt, billing: 'card', failedAttempts: 0, updatedAt: paidAtMs }],
    enrollments: [{ id: 5, courseId: 3, status: 'active', enrolledAt: paidAtMs, completedAt: null, cycle: 1, subscriptionBased: true }],
    certificates: [],
  }
}

test('lifecycle: paying now for a March start triggers no learning nudges until March', () => {
  const march = at('2027-02-28T23:00:00Z')
  assert.deepEqual(computeStages(learner(march), openWindow, now + 3 * DAY), [])
  assert.deepEqual(computeStages(learner(march), openWindow, now + 60 * DAY), [])
})

test('lifecycle: once it opens, the "not started yet" clock begins on opening day, not on the day they paid', () => {
  const march = at('2027-02-28T23:00:00Z')
  const stages = computeStages(learner(march), openWindow, march + 2 * HOUR)
  assert.equal(stages.length, 1)
  assert.equal(stages[0]!.track, 'I')
  assert.equal(stages[0]!.neverStarted, true)
  assert.equal(stages[0]!.enteredAt, march)
})

test('lifecycle: starting immediately is unchanged (learning nudges count from the payment)', () => {
  const stages = computeStages(learner(null), openWindow, now + 2 * HOUR)
  assert.equal(stages[0]!.track, 'I')
  assert.equal(stages[0]!.enteredAt, now)
})

/* ---------- emails ---------- */
test('the receipt email says when the programme opens, and offers the dashboard instead of lesson 1', () => {
  const t1 = LIFECYCLE_TEMPLATES.T1!
  const later = t1.render({ ...SAMPLE, startsOn: 'Monday 1 March 2027' }, links)
  assert.match(later.text, /opens on Monday 1 March 2027/)
  assert.ok(!/Watch lesson 1 today/.test(later.text))
  assert.match(later.preheader, /opens on Monday 1 March 2027/)
  const immediate = t1.render({ ...SAMPLE, startsOn: '' }, links)
  assert.match(immediate.text, /Watch lesson 1 today/)
  assert.ok(!/opens on/.test(immediate.text))
})

test('the receipt email shows the VAT-inclusive monthly total only where VAT applies', () => {
  const t1 = LIFECYCLE_TEMPLATES.T1!
  const withVat = t1.render({ ...SAMPLE, price: 3000, vatApplies: true, monthlyTotal: 3376 }, links).text
  assert.match(withVat, /₦3,000 a month plus 7\.5% VAT and the Paystack fee, ₦3,376 in all/)
  const legacy = t1.render({ ...SAMPLE, vatApplies: false }, links).text
  assert.ok(!/VAT/.test(legacy), 'the ₦2,000 legacy rate never mentions VAT')
})

import { EXEMPT } from '../emails/honesty-rules.js'

test('every price in marketing and offer emails says "a month", whichever tier the learner is on', () => {
  for (const price of [2000, 2500, 3000]) {
    const figure = `₦${price.toLocaleString('en-NG')}`
    for (const template of Object.values(LIFECYCLE_TEMPLATES)) {
      if (EXEMPT.has(template.id)) continue
      for (const ab of Array.from({ length: template.variantCount }, (_, i) => i)) {
        const r = template.render({ ...SAMPLE, price, vatApplies: price !== 2000 }, links, ab)
        const copy = `${r.subject}\n${r.preheader}\n${r.text}`
        const bare = copy.match(new RegExp(`${figure.replace('₦', '₦')}(?!(\\s|-)a(\\s|-)month|\\/month|,\\d)`, 'g'))
        assert.equal(bare, null, `${template.id} mentions ${figure} without "a month"`)
      }
    }
  }
})

/* ---------- WhatsApp: approved templates with ₦2,000 in their text ---------- */
import { LIFECYCLE_WHATSAPP } from './lifecycle/templates.js'

const withPrice = { ...SAMPLE, resumeCode: 'abc123', closesOn: 'Wednesday 31 December' } as typeof SAMPLE

test('WhatsApp templates that state ₦2,000 are sent only to someone whose price really is ₦2,000', () => {
  const priced = ['skillsair_offer_reminder', 'skillsair_window_closing', 'skillsair_payment_failed', 'skillsair_access_paused', 'skillsair_resume_offer']
  for (const name of priced) {
    const template = LIFECYCLE_WHATSAPP[name]!
    assert.ok(template.components({ ...withPrice, price: 2000, vatApplies: false }), `${name} still goes to ₦2,000 learners`)
    assert.equal(template.components({ ...withPrice, price: 3000, vatApplies: true }), null, `${name} is held back for ₦3,000`)
    assert.equal(template.components({ ...withPrice, price: 2500, vatApplies: true }), null, `${name} is held back for ₦2,500`)
  }
})

test('WhatsApp templates that quote no price are unaffected', () => {
  for (const name of ['skillsair_welcome', 'skillsair_course_complete', 'skillsair_certificate_reminder']) {
    assert.ok(LIFECYCLE_WHATSAPP[name]!.components({ ...withPrice, price: 3000, vatApplies: true, programmeSlug: 'programmes/x' }), name)
  }
})

/* ---------- the "scholarship reopened" email (W1) ---------- */
import { orList } from './lifecycle/context.js'

test('orList reads naturally', () => {
  assert.equal(orList([]), '')
  assert.equal(orList(['January 2027']), 'January 2027')
  assert.equal(orList(['January 2027', 'February 2027']), 'January 2027 or February 2027')
  assert.equal(orList(['January 2027', 'February 2027', 'March 2027']), 'January 2027, February 2027 or March 2027')
})

test('W1 tells a new lead the price with VAT, the start dates and (when live) the coupon, and the button carries the coupon', () => {
  const w1 = LIFECYCLE_TEMPLATES.W1!
  const plain = w1.render({ ...SAMPLE, price: 3000, vatApplies: true, monthlyTotal: 3376, coupon: null }, links)
  assert.match(plain.text, /open again/)
  assert.match(plain.text, /₦3,000 a month, plus 7\.5% VAT and the Paystack fee \(₦3,376 in all\)/)
  assert.match(plain.text, /choose January 2027, February 2027 or March 2027 as your start date/)
  assert.ok(!/coupon/i.test(plain.text), 'no coupon line when none is live')

  const withCoupon = w1.render({ ...SAMPLE, price: 3000, vatApplies: true, monthlyTotal: 3376, offerUrl: 'https://skillsair.com/r/abc123', coupon: { code: 'START2500', price: 2500, places: 64, endsOn: '31 December' } }, links)
  assert.match(withCoupon.text, /code \*{0,2}START2500\*{0,2} for ₦2,500 a month \(plus the charges shown at checkout\)/)
  assert.match(withCoupon.text, /first 64 learners/)
  assert.match(withCoupon.text, /ends 31 December/)
  assert.match(withCoupon.html, /https:\/\/skillsair\.com\/r\/abc123\?coupon=START2500/)
  const noResume = w1.render({ ...SAMPLE, offerUrl: 'https://skillsair.com/apply/offer?programme=cyber', coupon: { code: 'START2500', price: 2500, places: 3, endsOn: '31 December' } }, links)
  assert.match(noResume.html, /programme=cyber&(amp;)?coupon=START2500/)
})

test('W1 for someone on a locked ₦2,000 rate mentions no VAT and no start-date line when none are on offer', () => {
  const r = LIFECYCLE_TEMPLATES.W1!.render({ ...SAMPLE, price: 2000, vatApplies: false, startMonths: '', coupon: null }, links)
  assert.ok(!/VAT/.test(r.text))
  assert.ok(!/start date/.test(r.text))
  assert.match(r.text, /₦2,000 a month/)
})

test('after the owner changes the fee: a new learner cannot buy the old plan, a locked learner keeps it', () => {
  const none = { locked: false, tier: null } as const
  const oldPlan = { price: 2500, isActive: false }
  assert.equal(decidePlanAccess({ tier: 'current', windowOpen: true, lock: none, plan: oldPlan }).allowed, false)
  assert.equal(decidePlanAccess({ tier: 'current', windowOpen: true, lock: none, plan: { price: 3000, isActive: true } }).allowed, true)
  // Locked at 2500: may restart on the old (switched-off) 2500 plan, even with the window closed.
  const lock = { locked: true, tier: 'current', price: 2500 } as const
  assert.equal(decidePlanAccess({ tier: 'current', windowOpen: false, lock, plan: oldPlan }).allowed, true)
  // ...but not on the new 3000 plan, which would be a different price.
  assert.equal(decidePlanAccess({ tier: 'current', windowOpen: false, lock, plan: { price: 3000, isActive: true } }).allowed, false)
})
