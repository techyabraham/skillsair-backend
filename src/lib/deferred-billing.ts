import type { Payload } from 'payload'
import { randomUUID } from 'node:crypto'
import { logger } from './logger.js'
import { redis } from './redis.js'
import { createSubscription, verifyTransaction } from './paystack.js'
import { relationId } from './course-access.js'

/**
 * A card learner who pays now for a later start (say, in December for 1 March):
 *
 *  - the payment is a plain card charge that pays for the first month, which runs from the start date;
 *  - Paystack's monthly billing is set up from the saved card, first charging when the second month is due.
 *
 * Setting that up needs a call to Paystack, so it must be safe to repeat: it takes a lock, re-reads
 * the subscription, and does nothing if Paystack's subscription is already linked. The order
 * fulfilment job calls `scheduleAllPendingDeferredBilling` every few minutes until it works.
 * A card that cannot be charged again falls back to paying month by month, like transfer/OPay.
 */
type Outcome = 'scheduled' | 'switched_to_manual' | 'already_linked' | 'skipped' | 'busy'

interface SubscriptionRow {
  id: number
  status: string
  billing?: string | null
  startsAt?: string | null
  currentPeriodEnd?: string | null
  initialOrderReference?: string | null
  paystackSubscriptionCode?: string | null
  plan: unknown
}

export async function scheduleDeferredBilling(payload: Payload, subscriptionId: number, now = Date.now()): Promise<Outcome> {
  const lockKey = `deferred-billing:${subscriptionId}`
  const token = randomUUID()
  if ((await redis.set(lockKey, token, 'EX', 120, 'NX')) !== 'OK') return 'busy'
  try {
    const subscription = (await payload.findByID({ collection: 'subscriptions', id: subscriptionId, depth: 0, overrideAccess: true })) as unknown as SubscriptionRow
    if (subscription.paystackSubscriptionCode) return 'already_linked'
    if (subscription.billing !== 'card' || !subscription.startsAt || !subscription.initialOrderReference || subscription.status !== 'active') return 'skipped'
    const firstChargeAt = subscription.currentPeriodEnd ? Date.parse(subscription.currentPeriodEnd) : NaN
    // Paystack needs a future date; if the start date has somehow already passed there is nothing to defer.
    if (!Number.isFinite(firstChargeAt) || firstChargeAt <= now + 60_000) {
      logger.warn({ subscriptionId, firstChargeAt }, 'deferred_billing_date_not_in_future')
      return 'skipped'
    }
    const plan = await payload.findByID({ collection: 'plans', id: relationId(subscription.plan) as number, depth: 0, overrideAccess: true })
    if (!plan.paystackPlanCode) throw new Error('Plan has no Paystack plan code')

    const verification = await verifyTransaction(subscription.initialOrderReference)
    const authorization = verification.data.authorization
    const customerCode = verification.data.customer?.customer_code
    if (verification.data.status !== 'success') throw new Error('First payment is not successful at Paystack yet')
    if (!authorization?.authorization_code || authorization.reusable === false || !customerCode) {
      await payload.update({ collection: 'subscriptions', id: subscriptionId, data: { billing: 'manual' }, overrideAccess: true })
      logger.warn({ subscriptionId }, 'deferred_billing_card_not_reusable_switched_to_manual')
      return 'switched_to_manual'
    }
    const created = await createSubscription({
      customer: customerCode,
      plan: plan.paystackPlanCode,
      authorization: authorization.authorization_code,
      startDate: new Date(firstChargeAt).toISOString(),
    })
    await payload.update({
      collection: 'subscriptions',
      id: subscriptionId,
      data: { paystackSubscriptionCode: created.subscription_code, paystackEmailToken: created.email_token },
      overrideAccess: true,
    })
    logger.info({ subscriptionId, subscriptionCode: created.subscription_code, firstChargeAt: new Date(firstChargeAt).toISOString() }, 'deferred_billing_scheduled')
    return 'scheduled'
  } finally {
    await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, lockKey, token)
  }
}

/** Card subscriptions with a later start whose Paystack billing is not set up yet. */
export async function scheduleAllPendingDeferredBilling(payload: Payload, now = Date.now()): Promise<number> {
  const pending = await payload.find({
    collection: 'subscriptions',
    where: {
      and: [
        { billing: { equals: 'card' } },
        { status: { equals: 'active' } },
        { startsAt: { exists: true } },
        { paystackSubscriptionCode: { exists: false } },
        { currentPeriodEnd: { greater_than: new Date(now + 60_000).toISOString() } },
      ],
    },
    limit: 100,
    depth: 0,
    overrideAccess: true,
  })
  let done = 0
  for (const row of pending.docs) {
    try {
      const outcome = await scheduleDeferredBilling(payload, Number(row.id), now)
      if (outcome === 'scheduled' || outcome === 'switched_to_manual') done++
    } catch (err) {
      // Logged loudly: until this works the learner has paid but will not be billed automatically.
      logger.error({ err, subscriptionId: row.id }, 'deferred_billing_schedule_failed')
    }
  }
  return done
}
