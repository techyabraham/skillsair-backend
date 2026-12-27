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
import { requirePrerequisites } from '../../lib/prerequisites.js'
import { ownsCourseForever, relationId } from '../../lib/course-access.js'
import { isRenewalPlan } from '../../lib/renewal.js'
import { oneOffCoursePrice } from '../../lib/pricing.js'
import { assertCanStartPlan, assertManualRenewalAllowed, assertNoCurrentSubscription, findRenewableManualSubscription } from '../../lib/subscription-guards.js'
import { billingFor, PAYMENT_METHODS, paystackChannels } from '../../lib/billing.js'
import { oneOffCharge, planCharge } from '../../lib/scholarship-tiers.js'
import { prepareSubscriptionCheckout, rollbackCheckout, type PreparedCheckout } from '../../lib/subscription-checkout.js'
import { attachOrder } from '../../lib/coupons.js'
import { closeReplacedOrder } from '../../lib/order-replace.js'
import { cleanAdContext } from '../../lib/meta-capi.js'

const initiateSchema = z.object({
  attribution: z.string().max(1000).optional(),
  cameFrom: cameFromSchema,
  // Meta ads measurement: cookie choice and browser details from the website (see meta-capi.ts).
  adContext: z.unknown().optional(),
  type: z.enum(['course', 'subscription']),
  courseId: z.string().optional(),
  planId: z.string().optional(),
  // Bank transfer is the default; see PAYMENT_METHODS in billing.ts.
  paymentMethod: z.enum(PAYMENT_METHODS).optional().default('bank_transfer'),
  // "Complete payment" from order history: the learner's pending order this payment replaces.
  replacesOrderId: z.union([z.string(), z.number()]).optional(),
  // Year-end cohort: a coupon code for the ₦2,500 plan, and when the learner wants to start
  // (`now`, or `YYYY-MM`). Only ever checked against the server's own rules.
  couponCode: z.string().trim().max(64).optional(),
  startMonth: z.string().trim().max(16).optional(),
})

interface CourseDoc {
  id: number
  title: string
  price: number
  standardPrice?: number | null
  status: 'draft' | 'published'
}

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

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'https://skillsair.com'

async function handler(req: PayloadRequest): Promise<Response> {
  const user = await requireAuth(req)
  await paymentRateLimiter.check(req, user.id)
  const body = parseBody(initiateSchema, await readJsonBody(req))
  const payload = req.payload

  let amount = 0
  let courseId: number | undefined
  let planId: number | undefined
  let description = ''
  let paystackPlanCode: string | undefined
  // Month-by-month (transfer/OPay) payment that extends the learner's current plan by a month.
  let renewsSubscriptionId: number | undefined
  // Price, VAT and fee breakdown plus the learner's start choice and any held coupon place.
  let prepared: PreparedCheckout | null = null
  let orderMetadata: Record<string, unknown> = {}
  const paymentMethod = body.paymentMethod ?? 'bank_transfer'
  const billing = billingFor(paymentMethod)

  if (body.type === 'course') {
    if (!body.courseId || !isValidPayloadId(body.courseId)) {
      throw new AppError('VALIDATION_ERROR', 'A valid courseId is required')
    }
    const course = (await payload
      .findByID({ collection: 'courses', id: body.courseId, depth: 0 })
      .catch(() => null)) as unknown as CourseDoc | null
    if (!course || course.status !== 'published') {
      throw new AppError('NOT_FOUND', 'Course not found')
    }
    // The Access Scholarship is billed monthly through the course's scholarship plan, so a one-off
    // course payment is always the standard fee (when the course has one).
    const coursePrice = oneOffCoursePrice(course)
    if (coursePrice <= 0) {
      throw new AppError('VALIDATION_ERROR', 'This course is free and does not require payment')
    }
    if (body.startMonth && body.startMonth !== 'now') throw new AppError('VALIDATION_ERROR', 'Start dates apply to monthly plans. A one-time payment starts immediately.')
    // Every enrolment carries VAT; the Paystack fee is worked out on price + VAT.
    const charge = oneOffCharge(coursePrice)
    orderMetadata = { price: charge.price, vat: charge.vat, vatRate: charge.vatRate, paystackFee: charge.fee }
    amount = charge.total
    courseId = course.id
    await requirePrerequisites(payload, user.id, course.id)
    const existingEnrollment = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: user.id } }, { course: { equals: course.id } }] }, limit: 1, overrideAccess: true })
    if (await ownsCourseForever(payload, existingEnrollment.docs[0], user.id)) throw new AppError('ALREADY_EXISTS', 'You already own this course')
    description = course.title
  } else {
    if (!body.planId || !isValidPayloadId(body.planId)) {
      throw new AppError('VALIDATION_ERROR', 'A valid planId is required')
    }
    const plan = (await payload
      .findByID({ collection: 'plans', id: body.planId, depth: 0 })
      .catch(() => null)) as unknown as PlanDoc | null
    // A scholarship plan the owner has switched off (the fee changed) is still open to the learners locked to it;
    // the access guard below decides, and refuses everyone else.
    // A learner's own earlier plan stays open to them at its price, even once switched off (see renewal.ts).
    if (!plan || (!plan.isActive && plan.kind !== 'scholarship' && !(await isRenewalPlan(payload, user.id, plan)))) {
      throw new AppError('NOT_FOUND', 'Plan not found')
    }
    await assertCanStartPlan(payload, plan, user.id)
    const subscribedCourseId = relationId(plan.course)
    if (subscribedCourseId === undefined) throw new AppError('VALIDATION_ERROR', 'Subscription plan has no course')
    const subscribedCourse = await payload.findByID({ collection: 'courses', id: subscribedCourseId, depth: 0, overrideAccess: true }).catch(() => null)
    if (!subscribedCourse || subscribedCourse.status !== 'published') throw new AppError('NOT_FOUND', 'Subscription course is unavailable')
    await requirePrerequisites(payload, user.id, subscribedCourseId)
    const existingEnrollment = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: user.id } }, { course: { equals: subscribedCourseId } }] }, limit: 1, overrideAccess: true })
    if (await ownsCourseForever(payload, existingEnrollment.docs[0], user.id)) throw new AppError('ALREADY_EXISTS', 'You already own this course')
    const renewable = await findRenewableManualSubscription(payload, user.id, Number(subscribedCourseId))
    if (renewable) {
      assertManualRenewalAllowed(renewable, billing)
      if (billing === 'manual') renewsSubscriptionId = renewable.id
    } else {
      await assertNoCurrentSubscription(payload, user.id, Number(subscribedCourseId))
    }
    // Card payments become a Paystack subscription, so the plan must exist at Paystack with the
    // same price; transfer and OPay pay one month at a time and don't use the Paystack plan.
    if (billing === 'card') {
      if (!plan.paystackPlanCode) throw new AppError('VALIDATION_ERROR', 'Subscription plan is not configured for billing')
      // The Paystack plan charges the price, plus VAT where it applies, plus the Paystack fee each month.
      await verifyPlanConfiguration(plan.paystackPlanCode, planCharge(plan).total, plan.interval)
    }
    // A month-by-month renewal continues the learner's current plan: no new start date, no coupon.
    prepared = await prepareSubscriptionCheckout(payload, {
      plan,
      userId: user.id,
      billing,
      couponCode: renewsSubscriptionId ? undefined : body.couponCode,
      startChoice: renewsSubscriptionId ? undefined : body.startMonth,
    })
    orderMetadata = prepared.metadata
    amount = prepared.charge.total
    planId = plan.id
    courseId = subscribedCourseId as number
    description = plan.name
    // Only card payments become a Paystack subscription; transfer and OPay pay for one month. A card
    // payment for a later start is a plain card charge now; fulfilment sets up the Paystack
    // subscription to begin charging when the second month is due.
    if (billing === 'card' && !prepared.deferredCard) paystackPlanCode = plan.paystackPlanCode
  }

  const userDoc = (await payload.findByID({
    collection: 'users',
    id: user.id,
    depth: 0,
  })) as unknown as UserDoc

  await attributeUser(payload, { userId: user.id, value: body.attribution, source: 'cookie_checkout' })
  const snapshot = await attributionSnapshot(payload, user.id)
  const reference = generatePaystackReference(body.type, user.id)
  const adContext = cleanAdContext(body.adContext)

  try {
    const order = await payload.create({
      collection: 'orders',
      data: {
        user: user.id,
        type: body.type,
        course: courseId,
        plan: planId,
        // What the learner is charged: price + VAT + the Paystack fee (the breakdown is in metadata).
        amount,
        currency: 'NGN',
        status: 'pending',
        reference,
        // The visits that led to this checkout; the orders hook falls back to the account's.
        ...cameFromData(body.cameFrom),
        metadata: { ...snapshot, paymentMethod, ...orderMetadata, ...(adContext ? { adContext } : {}), ...(body.type === 'subscription' ? { billing } : {}), ...(renewsSubscriptionId ? { renewsSubscriptionId } : {}) },
      },
      overrideAccess: true,
    })
    if (prepared?.reservation) await attachOrder(payload, prepared.reservation.redemptionId, Number(order.id))

    // A card payment for a later start must be card-only so Paystack saves a card we can charge later.
    const channels = prepared?.deferredCard ? ['card'] : paystackChannels(paymentMethod, Boolean(paystackPlanCode))
    const paystackResponse = await initializeTransaction({
      amount: Math.round(amount * 100),
      email: userDoc.email,
      reference,
      callback_url: `${FRONTEND_URL}/payments/callback`,
      currency: 'NGN',
      ...(paystackPlanCode ? { plan: paystackPlanCode } : {}),
      // Card subscriptions renew from the saved card, so they're card-only; transfer and OPay use
      // their own channel; a one-off "Paystack" payment shows every option.
      ...(channels ? { channels } : {}),
      metadata: {
        userId: user.id,
        type: body.type,
        orderId: order.id,
        courseId,
        planId,
        description,
        paymentMethod,
        ...(body.type === 'subscription' ? { billing } : {}),
        ...(renewsSubscriptionId ? { renewsSubscriptionId } : {}),
        ...(prepared?.startsAt ? { startsAt: prepared.startsAt } : {}),
      },
    })

    await closeReplacedOrder(payload, { userId: user.id, replacesOrderId: body.replacesOrderId, newOrderId: order.id, type: body.type, courseId })

    return sendSuccess(
      {
        authorizationUrl: paystackResponse.data.authorization_url,
        reference,
        orderId: order.id,
      },
      undefined,
      201,
    )
  } catch (err) {
    // A coupon place held for this checkout goes straight back if payment could not be started.
    await rollbackCheckout(payload, prepared)
    throw err
  }
}

export const initiatePaymentEndpoint: Endpoint = {
  path: '/payments/initiate',
  method: 'post',
  handler: asyncHandler(handler),
}
