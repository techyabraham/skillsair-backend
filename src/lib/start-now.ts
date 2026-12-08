import type { Payload } from 'payload'
import { randomUUID } from 'node:crypto'
import { AppError } from '../types/index.js'
import { logger } from './logger.js'
import { redis } from './redis.js'
import { disableSubscription } from './paystack.js'
import { relationId } from './course-access.js'
import { planDayStart } from './guided-plan.js'
import { scheduleDeferredBilling } from './deferred-billing.js'
import { addDays } from '../utils/date-helpers.js'

/**
 * "Start my programme now": a learner who chose a later start (say March) and has already paid
 * can open the programme today, or any day before the date they picked. Starting earlier only ever
 * moves the date forward in time to now: never later, and never twice.
 *
 * What moves with it:
 *  - access opens now (the start date is the only thing the access gate reads);
 *  - the month they paid for runs from today instead of from the date they chose, so they get
 *    the same length of access, and the next payment falls one month from today;
 *  - for a card learner whose Paystack billing was already scheduled for the old date, that
 *    schedule is switched off and set up again for the new date;
 *  - their 12-week guided plan starts today (or on Monday, if today is a weekend).
 * The price they locked in at checkout never changes.
 */
export type StartNowResult =
  | { started: true; startsAt: string; currentPeriodEnd: string; billingRescheduled: boolean }
  | { started: false; reason: 'already_started'; startsAt: string | null }

interface SubscriptionRow {
  id: number
  user: unknown
  course: unknown
  plan: unknown
  status: string
  billing?: string | null
  startsAt?: string | null
  paystackSubscriptionCode?: string | null
  paystackEmailToken?: string | null
}

export async function startProgrammeNow(payload: Payload, args: { subscriptionId: number; userId: number | string; now?: number }): Promise<StartNowResult> {
  const now = args.now ?? Date.now()
  // The same lock the billing job takes, so the two never change one subscription at once.
  const lockKey = `deferred-billing:${args.subscriptionId}`
  const token = randomUUID()
  if ((await redis.set(lockKey, token, 'EX', 120, 'NX')) !== 'OK') throw new AppError('SERVICE_BUSY', 'We are finishing setting up your plan. Please try again in a minute.')
  let rescheduleCard = false
  let result!: StartNowResult
  try {
    const subscription = (await payload.findByID({ collection: 'subscriptions', id: args.subscriptionId, depth: 0, overrideAccess: true }).catch(() => null)) as unknown as SubscriptionRow | null
    if (!subscription || String(relationId(subscription.user)) !== String(args.userId)) throw new AppError('NOT_FOUND', 'No subscription found')
    if (subscription.status !== 'active') throw new AppError('VALIDATION_ERROR', 'This plan is not active')
    if (!subscription.startsAt || Date.parse(subscription.startsAt) <= now) return { started: false, reason: 'already_started', startsAt: subscription.startsAt ?? null }

    const plan = await payload.findByID({ collection: 'plans', id: relationId(subscription.plan) as number, depth: 0, overrideAccess: true })
    const startIso = new Date(now).toISOString()
    const periodEnd = addDays(new Date(now), plan.interval === 'annually' ? 365 : 30).toISOString()

    // Paystack's schedule for the old date is switched off first. If that fails nothing has changed and they can try again.
    const hadPaystackSchedule = Boolean(subscription.paystackSubscriptionCode && subscription.paystackEmailToken)
    if (subscription.billing !== 'manual' && hadPaystackSchedule) {
      try {
        await disableSubscription(subscription.paystackSubscriptionCode as string, subscription.paystackEmailToken as string)
      } catch (err) {
        logger.error({ err, subscriptionId: subscription.id }, 'start_now_paystack_disable_failed')
        throw new AppError('SERVICE_BUSY', 'We could not update your billing just now. Nothing has changed. Please try again in a few minutes.')
      }
    }

    await payload.update({
      collection: 'subscriptions',
      id: subscription.id,
      data: {
        startsAt: startIso,
        currentPeriodStart: startIso,
        currentPeriodEnd: periodEnd,
        ...(hadPaystackSchedule && subscription.billing !== 'manual' ? { paystackSubscriptionCode: null, paystackEmailToken: null } : {}),
      },
      overrideAccess: true,
    })
    const courseId = relationId(subscription.course)
    if (courseId !== undefined) {
      const enrollment = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: args.userId } }, { course: { equals: courseId } }] }, limit: 1, depth: 0, overrideAccess: true })
      if (enrollment.docs[0]) {
        await payload.update({ collection: 'enrollments', id: enrollment.docs[0].id, data: { planStartedAt: new Date(planDayStart(now)).toISOString() }, overrideAccess: true })
      }
    }
    rescheduleCard = subscription.billing !== 'manual'
    logger.info({ subscriptionId: subscription.id, userId: args.userId, was: subscription.startsAt, now: startIso, hadPaystackSchedule }, 'start_now')
    result = { started: true, startsAt: startIso, currentPeriodEnd: periodEnd, billingRescheduled: false }
  } finally {
    await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, lockKey, token)
  }
  // Card learners: set Paystack's monthly billing up again for the new date. A hiccup never undoes the
  // start; the billing job keeps retrying until it works (see deferred-billing.ts).
  if (rescheduleCard) {
    const outcome = await scheduleDeferredBilling(payload, args.subscriptionId, now).catch((err: unknown) => {
      logger.error({ err, subscriptionId: args.subscriptionId }, 'start_now_reschedule_failed')
      return null
    })
    result = { ...result, billingRescheduled: outcome === 'scheduled' }
  }
  return result
}
