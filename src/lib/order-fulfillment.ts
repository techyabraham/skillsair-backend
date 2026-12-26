import { recordCommissionForOrder } from './ambassadors/commissions.js'
import type { Payload } from 'payload'
import { logger } from './logger.js'
import { addDays } from '../utils/date-helpers.js'
import { planDayStart } from './guided-plan.js'
import { issueCertificate } from '../hooks/courses/afterComplete.js'
import { MANUAL_ENROLLMENT_REF, relationId, ownsCourseForever } from './course-access.js'
import { withLock } from './locks.js'
import { applyLeadEvent, findLeadForUser } from './leads.js'
import { disableAtPaystack } from './billing.js'
import { findRenewableManualSubscription } from './subscription-guards.js'
import { onLifecycleEvent } from './lifecycle/events.js'
import { ensureBonusEnrollments } from './bonus-access.js'
import { redeemForOrder } from './coupons.js'
import { scheduleDeferredBilling } from './deferred-billing.js'
import { cleanAdContext, metaCapiConfigured, sendPurchaseToMeta } from './meta-capi.js'

/**
 * A learner whose renewal failed (or whose plan lapsed) restarts by paying again, which creates
 * a new subscription. The old one is switched off at Paystack so it can never charge as well.
 * A month-by-month (transfer/OPay) plan whose month has ended is closed the same way when the
 * learner starts a new plan (for example, switching to card during the grace days).
 */
async function replaceOlderSubscriptions(payload: Payload, userId: number | string, courseId: number | string, keepId: number | string): Promise<number[]> {
  const older = await payload.find({
    collection: 'subscriptions',
    where: {
      and: [
        { user: { equals: userId } },
        { course: { equals: courseId } },
        { id: { not_equals: keepId } },
        {
          or: [
            { status: { in: ['past_due', 'expired'] } },
            { and: [{ billing: { equals: 'manual' } }, { status: { in: ['active', 'cancelled'] } }, { currentPeriodEnd: { less_than: new Date().toISOString() } }] },
          ],
        },
      ],
    },
    limit: 20,
    depth: 0,
    overrideAccess: true,
  })
  const replaced: number[] = []
  for (const doc of older.docs as unknown as Array<{ id: number; status: string; billing?: string | null; paystackSubscriptionCode?: string | null; paystackEmailToken?: string | null }>) {
    if (doc.billing === 'manual' && doc.status !== 'expired') {
      await payload.update({ collection: 'subscriptions', id: doc.id, data: { status: 'expired' }, overrideAccess: true })
    } else if (doc.status === 'past_due') {
      await disableAtPaystack(doc, 'replaced_by_new_subscription')
      await payload.update({ collection: 'subscriptions', id: doc.id, data: { status: 'expired' }, overrideAccess: true })
    }
    replaced.push(doc.id)
  }
  return replaced
}

/** A paid learner leaves the follow-up funnel: no more reminders, and out of Imisi's queue. */
async function markLeadPaid(payload: Payload, userId: number, email: string): Promise<void> {
  try {
    const lead = await findLeadForUser(payload, { id: userId, email, role: 'student' })
    if (!lead || lead.status === 'paid') return
    await applyLeadEvent(payload, lead, { type: 'paid' })
  } catch (err) {
    logger.error({ err, userId }, 'lead_mark_paid_failed')
  }
}

/**
 * A first enrolment is the conversion the ads optimise for. The order is marked `adConversion` (the
 * website's payment page sends its Pixel Purchase only for marked orders), then reported to Meta's
 * Conversions API (see meta-capi.ts). Never blocks or fails the enrolment.
 */
async function recordAdConversion(
  payload: Payload,
  doc: { id: number | string; reference?: unknown; paidAt?: string | null; amount?: unknown; currency?: unknown },
  userId: number,
  email: string,
  courseId: number | string,
): Promise<void> {
  try {
    const latest = async () => ((await payload.findByID({ collection: 'orders', id: doc.id, depth: 0, overrideAccess: true })) as unknown as { metadata?: Record<string, unknown> | null }).metadata ?? {}
    const metadata = await latest()
    await payload.update({ collection: 'orders', id: doc.id, data: { metadata: { ...metadata, adConversion: true } }, overrideAccess: true })
    if (!metaCapiConfigured()) return
    const adContext = cleanAdContext(metadata.adContext)
    if (!adContext?.consent) return
    const course = (await payload.findByID({ collection: 'courses', id: courseId, depth: 0, overrideAccess: true })) as unknown as { id: number; slug?: string | null; title?: string | null }
    const result = await sendPurchaseToMeta({
      reference: String(doc.reference), paidAt: doc.paidAt, amount: Number(doc.amount), currency: String(doc.currency || 'NGN'),
      email, userId, course: { id: course.id, slug: course.slug, title: course.title }, adContext,
    })
    await payload.update({ collection: 'orders', id: doc.id, data: { metadata: { ...(await latest()), metaCapi: result.sent ? { sentAt: new Date().toISOString() } : { skipped: result.reason } } }, overrideAccess: true })
  } catch (err) {
    logger.warn({ err, orderId: doc.id }, 'ad_conversion_record_failed')
  }
}

/** Can be retried safely after an order is marked paid. */
export async function fulfillOrder(payload: Payload, orderId: number | string): Promise<void> {
  await withLock(`order-fulfillment:${orderId}`, 600, () => fulfillLockedOrder(payload, orderId))
}

async function fulfillLockedOrder(payload: Payload, orderId: number | string): Promise<void> {
  const doc = await payload.findByID({ collection: 'orders', id: orderId, depth: 0, overrideAccess: true })
  if (doc.status !== 'success' || doc.fulfilledAt) return
  const userId = relationId(doc.user)
  if (userId === undefined) throw new Error('Paid order has no user')
  const user = await payload.findByID({ collection: 'users', id: userId, depth: 0, overrideAccess: true })
  let replacedSubscriptionIds: number[] = []
  let paidSubscriptionId: number | undefined
  // A transfer/OPay payment for the next month of an existing month-by-month plan.
  let renewal: { subscriptionId: number; recovered: boolean } | undefined
  const meta = (doc.metadata ?? {}) as { billing?: string; renewsSubscriptionId?: number | string; startsAt?: string; deferredCard?: boolean; redemptionId?: number | string }

  if (doc.type === 'course') {
    const courseId = relationId(doc.course)
    if (courseId === undefined) throw new Error('Paid course order has no course')
    const course = await payload.findByID({ collection: 'courses', id: courseId, depth: 0, overrideAccess: true })
    const existing = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: userId } }, { course: { equals: courseId } }] }, limit: 1, overrideAccess: true })
    if (!existing.totalDocs) await payload.create({ collection: 'enrollments', data: { student: userId, course: courseId, status: 'active', orderId: doc.reference }, overrideAccess: true })
    else if (existing.docs[0]?.subscription || existing.docs[0]?.orderId === MANUAL_ENROLLMENT_REF) await payload.update({ collection: 'enrollments', id: existing.docs[0].id, data: { subscription: null, orderId: doc.reference }, overrideAccess: true })
  } else if (doc.type === 'subscription') {
    const planId = relationId(doc.plan)
    if (planId === undefined) throw new Error('Paid subscription order has no plan')
    const plan = await payload.findByID({ collection: 'plans', id: planId, depth: 0, overrideAccess: true })
    const courseId = relationId(plan.course)
    if (courseId === undefined) throw new Error('Subscription plan has no course')
    const existing = await payload.find({ collection: 'subscriptions', where: { initialOrderReference: { equals: doc.reference } }, limit: 1, overrideAccess: true })
    type RenewableSubscription = { id: number; user: unknown; course: unknown; currentPeriodEnd?: string | null }
    // A transfer/OPay payment renews the learner's month-by-month plan for this programme: the one
    // named at checkout or, when two checkouts were paid, the plan the first one created (so a
    // second payment adds a month instead of starting a duplicate plan).
    const renewing = meta.renewsSubscriptionId
      ? ((await payload.findByID({ collection: 'subscriptions', id: meta.renewsSubscriptionId, depth: 0, overrideAccess: true }).catch(() => null)) as unknown as RenewableSubscription | null)
      : meta.billing === 'manual' && !existing.totalDocs
        ? ((await findRenewableManualSubscription(payload, Number(userId), Number(courseId))) as unknown as RenewableSubscription | null)
        : null
    let subscriptionId = existing.docs[0]?.id
    if (renewing && String(relationId(renewing.user)) === String(userId) && String(relationId(renewing.course)) === String(courseId)) {
      // Adds a month from the end of the paid month (or from today if it has already ended), so
      // paying early never loses days and paying during the grace days starts a fresh month.
      const paidAt = doc.paidAt ? new Date(doc.paidAt).getTime() : Date.now()
      const currentEnd = renewing.currentPeriodEnd ? Date.parse(renewing.currentPeriodEnd) : 0
      const start = new Date(Math.max(paidAt, currentEnd))
      await payload.update({ collection: 'subscriptions', id: renewing.id, data: {
        status: 'active', currentPeriodStart: start.toISOString(), currentPeriodEnd: addDays(start, plan.interval === 'annually' ? 365 : 30).toISOString(),
        cancelledAt: null, failedAttempts: 0, lastFailedAt: null,
      }, overrideAccess: true })
      subscriptionId = renewing.id
      renewal = { subscriptionId: Number(renewing.id), recovered: currentEnd < paidAt }
    } else if (!existing.totalDocs) {
      const now = doc.paidAt ? new Date(doc.paidAt) : new Date()
      // A learner who chose a later start pays now and the first month runs from that date. If they paid
      // after the date they chose (a late bank transfer), they simply start now: they are never made to wait.
      const chosenStart = meta.startsAt ? new Date(meta.startsAt) : null
      const later = chosenStart !== null && Number.isFinite(chosenStart.getTime()) && chosenStart.getTime() > now.getTime() ? chosenStart : null
      const periodStart = later ?? now
      const subscription = await payload.create({ collection: 'subscriptions', data: {
        user: userId, plan: planId, course: courseId, status: 'active', initialOrderReference: doc.reference,
        ...(later ? { startsAt: later.toISOString() } : {}),
        currentPeriodStart: periodStart.toISOString(), currentPeriodEnd: addDays(periodStart, plan.interval === 'annually' ? 365 : 30).toISOString(),
        // Joining on the Access Scholarship plan locks the ₦2,000-a-month rate (see price-lock.ts).
        priceLocked: plan.kind === 'scholarship',
        // Transfer/OPay: paid month by month (no Paystack subscription); card: Paystack renews it.
        billing: meta.billing === 'manual' ? 'manual' : 'card',
      }, overrideAccess: true })
      subscriptionId = subscription.id
    }
    if (subscriptionId !== undefined) replacedSubscriptionIds = await replaceOlderSubscriptions(payload, userId, courseId, subscriptionId)
    // The coupon place held at checkout becomes a paid use (safe to repeat).
    if (!renewing && meta.redemptionId !== undefined) {
      await redeemForOrder(payload, Number(doc.id), Number(meta.redemptionId)).catch((err: unknown) => logger.error({ err, orderId: doc.id }, 'coupon_redeem_failed'))
    }
    paidSubscriptionId = subscriptionId === undefined ? undefined : Number(subscriptionId)
    const enrollments = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: userId } }, { course: { equals: courseId } }] }, limit: 1, overrideAccess: true })
    const enrollment = enrollments.docs[0]
    // A later start: the guided plan begins on the opening day, not the day they paid, so week 1 is not spent before the programme opens.
    let planStartedAt: string | undefined
    if (!renewing && subscriptionId !== undefined) {
      const startRow = (await payload.findByID({ collection: 'subscriptions', id: subscriptionId, depth: 0, overrideAccess: true })) as { startsAt?: string | null }
      if (startRow.startsAt) planStartedAt = new Date(planDayStart(Date.parse(startRow.startsAt))).toISOString()
    }
    if (!enrollment) await payload.create({ collection: 'enrollments', data: { student: userId, course: courseId, status: 'active', orderId: doc.reference, subscription: subscriptionId, ...(planStartedAt ? { planStartedAt } : {}) }, overrideAccess: true })
    // Point the enrolment at the plan just paid for, so access follows it. Covers a renewal, a Studio grant
    // turning paid, and a WordPress learner whose dated access had ended (their enrolment had no plan, so it
    // kept checking the old end date and they stayed locked out after paying). A one-time owner is left alone.
    else if (!(await ownsCourseForever(payload, enrollment as unknown as Record<string, unknown>, userId))) await payload.update({ collection: 'enrollments', id: enrollment.id, data: { subscription: subscriptionId, ...(enrollment.orderId === MANUAL_ENROLLMENT_REF ? { orderId: doc.reference } : {}), ...(planStartedAt ? { planStartedAt } : {}) }, overrideAccess: true })
    // Card + later start: set up Paystack's monthly billing to begin when the second month is due.
    // A hiccup here never blocks the learner; the fulfilment job keeps retrying (see deferred-billing.ts).
    if (meta.deferredCard && !renewing && subscriptionId !== undefined) {
      await scheduleDeferredBilling(payload, Number(subscriptionId)).catch((err: unknown) => logger.error({ err, subscriptionId }, 'deferred_billing_first_attempt_failed'))
    }
  } else if (doc.type === 'certificate') {
    const courseId = relationId(doc.course)
    if (courseId === undefined) throw new Error('Paid certificate order has no course')
    const enrollment = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: userId } }, { course: { equals: courseId } }, { status: { equals: 'completed' } }] }, limit: 1, overrideAccess: true })
    if (!enrollment.totalDocs) throw new Error('Certificate course is not complete')
    const receipt = { reference: String(doc.reference), amount: Number(doc.amount), paidAt: String(doc.paidAt ?? new Date().toISOString()) }
    const exam = await payload.find({ collection: 'quizzes', where: { and: [{ course: { equals: courseId } }, { kind: { equals: 'final_exam' } }, { isPublished: { equals: true } }] }, limit: 1, depth: 0, overrideAccess: true })
    if (!exam.totalDocs) {
      // No final exam published for this programme yet: the certificate is issued straight away
      // (T9 carries the receipt), so nobody pays and then waits for an exam that doesn't exist.
      await issueCertificate(payload, userId, courseId, receipt)
    } else {
      // Pay first, then the exam: the fee unlocks the final exam (retakes included); passing it issues
      // the certificate. The exam-ready email (T12) carries the receipt.
      const existing = await payload.find({ collection: 'certificate-entitlements', where: { and: [{ student: { equals: userId } }, { course: { equals: courseId } }, { status: { not_equals: 'refunded' } }] }, limit: 1, depth: 0, overrideAccess: true })
      if (!existing.totalDocs) {
        await payload.create({ collection: 'certificate-entitlements', data: { student: userId, course: courseId, order: doc.id, status: 'awaiting_exam', paidAt: receipt.paidAt }, overrideAccess: true })
        await onLifecycleEvent(payload, { type: 'exam_ready', userId: Number(userId), courseId: Number(courseId), receipt })
      }
    }
  }

  await payload.update({ collection: 'orders', id: doc.id, data: { fulfilledAt: new Date().toISOString() }, overrideAccess: true })
  try { await recordCommissionForOrder(payload, Number(doc.id)) }
  catch { logger.error({ orderId: doc.id }, 'ambassador_order_commission_failed') }
  if (doc.type === 'course' || doc.type === 'subscription') {
    const paidCourseId = relationId(doc.course)
    if (renewal) {
      await onLifecycleEvent(payload, { type: 'renewal_success', subscriptionId: renewal.subscriptionId, recovered: renewal.recovered, reference: String(doc.reference), amount: Number(doc.amount) })
    } else if (paidCourseId !== undefined) {
      // A first enrolment (not a renewal or a restart) is the conversion the ads optimise for.
      if (!replacedSubscriptionIds.length) await recordAdConversion(payload, doc, Number(userId), user.email, paidCourseId)
      await onLifecycleEvent(
        payload,
        replacedSubscriptionIds.length && paidSubscriptionId !== undefined
          ? { type: 'resubscribed', userId: Number(userId), courseId: Number(paidCourseId), subscriptionId: paidSubscriptionId, replacedSubscriptionIds }
          : { type: 'first_payment_success', userId: Number(userId), courseId: Number(paidCourseId), orderId: Number(doc.id), subscriptionId: paidSubscriptionId },
      )
    }
    await markLeadPaid(payload, Number(userId), user.email)
    // Free bonus courses (Freelancer's Academy, CV & LinkedIn) appear in "My courses" once paid.
    await ensureBonusEnrollments(payload, Number(userId)).catch((err: unknown) => logger.warn({ err, userId }, 'bonus_enrollments_failed'))
  }
}
