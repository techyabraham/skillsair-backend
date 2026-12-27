import { attributeUser, attributionSnapshot } from '../../lib/ambassadors/attribution.js'
import { cameFromData, cameFromSchema } from '../../lib/came-from.js'
import type { Endpoint, PayloadRequest } from 'payload'
import { z } from 'zod'
import { parseBody, sendSuccess, asyncHandler, readJsonBody } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/authenticate.js'
import { paymentRateLimiter } from '../../lib/rate-limiter.js'
import { isValidPayloadId } from '../../utils/sanitize.js'
import { initializeTransaction, verifyPlanConfiguration } from '../../lib/paystack.js'
import { generatePaystackReference } from '../../utils/generate-code.js'
import { AppError } from '../../types/index.js'
import { ownsCourseForever, relationId } from '../../lib/course-access.js'
import { isRenewalPlan } from '../../lib/renewal.js'
import { requirePrerequisites } from '../../lib/prerequisites.js'
import { assertCanStartPlan, assertNoCurrentSubscription } from '../../lib/subscription-guards.js'
import { planCharge } from '../../lib/scholarship-tiers.js'
import { prepareSubscriptionCheckout, rollbackCheckout } from '../../lib/subscription-checkout.js'
import { attachOrder } from '../../lib/coupons.js'

const subscribeSchema = z.object({
  attribution: z.string().max(1000).optional(),
  cameFrom: cameFromSchema,
  planId: z.string().min(1),
})

interface PlanDoc {
  id: number
  name: string
  price: number
  isActive: boolean
  paystackPlanCode: string
  course: number | { id: number }
  interval: 'monthly' | 'annually'
  kind?: 'scholarship' | 'standard' | null
  scholarshipTier?: 'legacy' | 'current' | 'coupon' | null
}

interface UserDoc {
  id: number
  email: string
}

interface SubscriptionDoc {
  status: 'active' | 'cancelled' | 'expired'
}

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'https://skillsair.com'

async function handler(req: PayloadRequest): Promise<Response> {
  const user = await requireAuth(req)
  await paymentRateLimiter.check(req, user.id)
  const body = parseBody(subscribeSchema, await readJsonBody(req))
  if (!isValidPayloadId(body.planId)) {
    throw new AppError('VALIDATION_ERROR', 'Invalid plan id')
  }

  const payload = req.payload

  const plan = (await payload
    .findByID({ collection: 'plans', id: body.planId, depth: 0 })
    .catch(() => null)) as unknown as PlanDoc | null
  // A scholarship plan the owner has switched off (the fee changed) is still open to the learners locked to it;
  // the access guard below decides, and refuses everyone else.
  if (!plan || (!plan.isActive && plan.kind !== 'scholarship' && !(await isRenewalPlan(payload, user.id, plan)))) {
    throw new AppError('NOT_FOUND', 'Plan not found')
  }
  await assertCanStartPlan(payload, plan, user.id)
  if (!plan.paystackPlanCode) throw new AppError('VALIDATION_ERROR', 'Subscription plan is not configured for billing')
  // The Paystack plan charges the price, plus VAT where it applies, plus the Paystack fee.
  await verifyPlanConfiguration(plan.paystackPlanCode, planCharge(plan).total, plan.interval)
  const courseId = relationId(plan.course)
  if (courseId === undefined) throw new AppError('VALIDATION_ERROR', 'Subscription plan has no course')
  const subscribedCourse = await payload.findByID({ collection: 'courses', id: courseId, depth: 0, overrideAccess: true }).catch(() => null)
  if (!subscribedCourse || subscribedCourse.status !== 'published') throw new AppError('NOT_FOUND', 'Subscription course is unavailable')
  await requirePrerequisites(payload, user.id, courseId)

  await assertNoCurrentSubscription(payload, user.id, Number(courseId))
  const existingEnrollment = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: user.id } }, { course: { equals: courseId } }] }, limit: 1, overrideAccess: true })
  if (await ownsCourseForever(payload, existingEnrollment.docs[0], user.id)) throw new AppError('ALREADY_EXISTS', 'You already own this course')

  const userDoc = (await payload.findByID({
    collection: 'users',
    id: user.id,
    depth: 0,
  })) as unknown as UserDoc

  await attributeUser(payload, { userId: user.id, value: body.attribution, source: 'cookie_checkout' })
  const snapshot = await attributionSnapshot(payload, user.id)
  // Same rules as the main checkout: tier, coupon, VAT. This endpoint starts immediately and takes
  // no coupon, so the coupon plan is only reachable here through a learner's own locked rate.
  const prepared = await prepareSubscriptionCheckout(payload, { plan, userId: user.id, billing: 'card' })
  const charged = prepared.charge.total
  const reference = generatePaystackReference('subscription', user.id)
  try {
  const order = await payload.create({
    collection: 'orders',
    data: {
      user: user.id,
      type: 'subscription',
      plan: plan.id,
      course: courseId,
      amount: charged,
      currency: 'NGN',
      status: 'pending',
      reference,
      // The visits that led to this checkout; the orders hook falls back to the account's.
      ...cameFromData(body.cameFrom),
      metadata: { ...snapshot, paymentMethod: 'paystack', billing: 'card', ...prepared.metadata },
    },
    overrideAccess: true,
  })
  if (prepared.reservation) await attachOrder(payload, prepared.reservation.redemptionId, Number(order.id))

  const paystackResponse = await initializeTransaction({
    amount: Math.round(charged * 100),
    email: userDoc.email,
    reference,
    callback_url: `${FRONTEND_URL}/subscriptions/callback`,
    currency: 'NGN',
    plan: plan.paystackPlanCode,
    // Paystack renews subscriptions from a saved card, so monthly plans are card-only.
    channels: ['card'],
    metadata: {
      userId: user.id,
      type: 'subscription',
      orderId: order.id,
      planId: plan.id,
    },
  })

  return sendSuccess(
    { authorizationUrl: paystackResponse.data.authorization_url, reference, orderId: order.id },
    undefined,
    201,
  )
  } catch (err) {
    await rollbackCheckout(payload, prepared)
    throw err
  }
}

export const subscribeEndpoint: Endpoint = {
  path: '/subscriptions/subscribe',
  method: 'post',
  handler: asyncHandler(handler),
}
