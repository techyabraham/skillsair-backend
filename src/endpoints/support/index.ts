import type { Endpoint, PayloadRequest } from 'payload'
import { z } from 'zod'
import { asyncHandler, parseBody, readJsonBody, sendSuccess } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/authenticate.js'
import { AppError } from '../../types/index.js'
import { logger } from '../../lib/logger.js'
import { checkRateLimit, canRequestPasswordReset, storePasswordResetToken } from '../../lib/redis.js'
import { generateSecureToken, hashToken } from '../../utils/generate-code.js'
import { passwordResetEmail, sendEmail, supportCodeEmail } from '../../lib/resend.js'
import { buildOffer, findPublishedCourseBySlug, type OfferCourseDoc } from '../../lib/offers.js'
import { verifyTransaction } from '../../lib/paystack.js'
import { confirmPayment } from '../../lib/payment-confirm.js'
import { certificatePrice } from '../../lib/pricing.js'
import { startChatEnrolment } from '../../lib/chat-enrol.js'
import { sendOwnerReport } from '../../jobs/monitoring.js'
import {
  buildLearnerSummary,
  chatIdentifier,
  chatIdentifierHash,
  checkEmailCode,
  findUserByEmail,
  findUserIdByPhone,
  generateCode,
  maskEmail,
  requireSupportAgent,
  storeEmailCode,
} from '../../lib/support.js'

/**
 * Server-to-server API for the support agent (skillsair-support-agent), plus the website chat
 * identity for signed-in learners. See docs/SUPPORT-API.md.
 */

const FRONTEND_URL = (process.env.FRONTEND_URL ?? 'https://skillsair.com').replace(/\/$/, '')

/** One shared budget for the whole agent service (it calls from one server). */
async function agentBudget(name: string, limit: number, windowSeconds: number, key = 'all'): Promise<void> {
  const result = await checkRateLimit(`support-${name}:${key}`, limit, windowSeconds)
  if (!result.allowed) throw new AppError('RATE_LIMITED', 'Too many requests. Please try again later.')
}

const lookupSchema = z
  .object({
    phone: z.string().trim().min(7).max(20).optional(),
    userId: z.coerce.number().int().positive().optional(),
  })
  .refine((value) => Boolean(value.phone) !== Boolean(value.userId), { message: 'Give exactly one of phone or userId' })

/** GET /api/support/learner?phone=+234... or ?userId=123: the learner's account summary, or found: false. */
async function learnerHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('lookup', 3000, 15 * 60)
  const url = new URL(req.url ?? '', 'http://localhost')
  const query = parseBody(lookupSchema, {
    phone: url.searchParams.get('phone') ?? undefined,
    userId: url.searchParams.get('userId') ?? undefined,
  })
  const userId = query.userId ?? (query.phone ? await findUserIdByPhone(req.payload, query.phone) : null)
  if (!userId) return sendSuccess({ found: false })
  const learner = await buildLearnerSummary(req.payload, userId)
  return sendSuccess(learner ? { found: true, learner } : { found: false })
}

const userIdSchema = z.object({ userId: z.number().int().positive() })

/**
 * POST /api/support/login-link { userId }: emails the learner a password reset link (the same
 * email as Forgot password). The link goes only to the account's own address, never into the chat.
 */
async function loginLinkHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('login-link', 300, 15 * 60)
  const { userId } = parseBody(userIdSchema, await readJsonBody(req))
  const user = (await req.payload.findByID({ collection: 'users', id: userId, depth: 0, overrideAccess: true }).catch(() => null)) as unknown as
    | { id: number; email: string; firstName: string }
    | null
  if (!user) throw new AppError('NOT_FOUND', 'No such learner')
  if (!(await canRequestPasswordReset(user.email.toLowerCase()))) {
    return sendSuccess({ sent: false, reason: 'too_many_requests' })
  }
  const token = generateSecureToken()
  await storePasswordResetToken(hashToken(token), user.id)
  try {
    await sendEmail(user.email, passwordResetEmail(user.firstName, `${FRONTEND_URL}/reset-password?token=${token}`))
  } catch (err) {
    logger.error({ err, userId: user.id }, 'support_login_link_email_failed')
    return sendSuccess({ sent: false, reason: 'email_failed' })
  }
  return sendSuccess({ sent: true })
}

const codeStartSchema = z.object({
  email: z.string().trim().email().max(254),
  conversationRef: z.string().trim().min(1).max(100),
})

/**
 * POST /api/support/email-code/start { email, conversationRef }: emails a 6-digit code if an
 * account has this address. The answer is the same either way, so the chat can't be used to find
 * out who has an account.
 */
async function codeStartHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('code-start', 600, 15 * 60)
  const body = parseBody(codeStartSchema, await readJsonBody(req))
  const email = body.email.toLowerCase()
  // Per address and per conversation, so one chat can't flood someone's inbox.
  await agentBudget('code-email', 3, 60 * 60, email)
  await agentBudget('code-conversation', 5, 60 * 60, body.conversationRef)
  const user = await findUserByEmail(req.payload, email)
  if (user) {
    const code = generateCode()
    await storeEmailCode(body.conversationRef, email, code)
    try {
      await sendEmail(user.email, supportCodeEmail(user.firstName, code))
    } catch (err) {
      logger.error({ err, userId: user.id }, 'support_code_email_failed')
    }
  }
  return sendSuccess({ message: 'If an account uses this email, a code has been sent to it.' })
}

const codeCheckSchema = codeStartSchema.extend({ code: z.string().trim().regex(/^\d{6}$/, 'The code is 6 digits') })

/** POST /api/support/email-code/check { email, code, conversationRef }: { verified, userId? }. */
async function codeCheckHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('code-check', 1200, 15 * 60)
  const body = parseBody(codeCheckSchema, await readJsonBody(req))
  const email = body.email.toLowerCase()
  const result = await checkEmailCode(body.conversationRef, email, body.code)
  if (result !== 'ok') return sendSuccess({ verified: false, reason: result })
  const user = await findUserByEmail(req.payload, email)
  if (!user) return sendSuccess({ verified: false, reason: 'expired' })
  return sendSuccess({ verified: true, userId: user.id })
}

/**
 * GET /api/support/chat-identity (signed-in learner): what the website chat widget needs so
 * Chatwoot (and the agent) know who is chatting. The hash is computed here so the inbox's
 * identity-validation token never reaches the browser.
 */
async function chatIdentityHandler(req: PayloadRequest): Promise<Response> {
  const authUser = await requireAuth(req)
  const token = process.env.CHATWOOT_WEBSITE_HMAC_TOKEN ?? ''
  if (!token) throw new AppError('FEATURE_DISABLED', 'Website chat identity is not configured')
  const user = (await req.payload.findByID({ collection: 'users', id: authUser.id, depth: 0, overrideAccess: true })) as unknown as {
    id: number
    email: string
    firstName: string
    lastName?: string
  }
  const identifier = chatIdentifier(user.id)
  return sendSuccess({
    identifier,
    identifierHash: chatIdentifierHash(identifier, token),
    name: [user.firstName, user.lastName].filter(Boolean).join(' '),
    email: user.email,
  })
}


/** GET /api/support/programmes: every published programme the agent may talk about. */
async function programmesHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('catalog', 3000, 15 * 60)
  const result = await req.payload.find({
    collection: 'courses',
    where: { status: { equals: 'published' } },
    sort: 'title',
    limit: 100,
    depth: 1,
    overrideAccess: true,
  })
  const programmes = (result.docs as unknown as OfferCourseDoc[]).map((course) => ({
    title: course.title,
    slug: course.slug,
    phoneFriendly: Boolean(course.phoneFriendly),
    url: `${FRONTEND_URL}/programmes/${course.slug}`,
  }))
  return sendSuccess({ programmes, applyUrl: `${FRONTEND_URL}/apply`, certificateFee: certificatePrice() })
}

const offerSchema = z.object({
  programme: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/, 'Use the programme slug'),
  userId: z.coerce.number().int().positive().optional(),
})

/**
 * GET /api/support/offer?programme=<slug>[&userId=]: today's price for this programme, as the
 * offer page would show it (the learner's locked rate when userId is a verified learner), plus
 * the certificate fee (quoted openly: optional, paid after finishing).
 */
async function offerHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('catalog', 3000, 15 * 60)
  const url = new URL(req.url ?? '', 'http://localhost')
  const query = parseBody(offerSchema, {
    programme: url.searchParams.get('programme') ?? undefined,
    userId: url.searchParams.get('userId') ?? undefined,
  })
  const course = await findPublishedCourseBySlug(req.payload, query.programme)
  if (!course) return sendSuccess({ found: false })
  const offer = await buildOffer(req.payload, course, query.userId)
  return sendSuccess({
    found: true,
    offer: {
      programme: offer.programme,
      school: offer.school,
      url: `${FRONTEND_URL}/programmes/${offer.slug}`,
      applyUrl: `${FRONTEND_URL}/apply`,
      windowOpen: offer.windowOpen,
      closesAt: offer.closesAt,
      billing: offer.billing,
      scholarshipMonthly: offer.windowOpen || offer.priceLocked ? { price: offer.price, total: offer.monthlyCharge?.total ?? null, vat: offer.monthlyCharge?.vat ?? 0, fee: offer.monthlyCharge?.fee ?? null } : null,
      standardOnce: { price: offer.standardPrice, total: offer.standardCharge.total },
      standardMonthly: offer.standardMonthlyCharge ? { price: offer.standardMonthlyCharge.price, total: offer.standardMonthlyCharge.total } : null,
      priceLocked: offer.priceLocked,
      startOptions: offer.startOptions.map((option) => option.label),
      durationMonths: offer.durationMonths,
      weeklyHours: offer.weeklyHours,
      requirements: offer.requirements,
      phoneFriendly: offer.phoneFriendly,
      phoneFriendlyAlternatives: offer.phoneFriendlyAlternatives,
      certificateFee: certificatePrice(),
    },
  })
}

const paymentSchema = z.object({ reference: z.string().trim().regex(/^SAS-[a-z_]+-\d+-\d+$/, 'Not a SkillsAir payment reference') })

/**
 * GET /api/support/payment?reference=SAS-…: what happened to one payment, for the "my payment
 * didn't go through" message the site pre-fills. Gives the status, the programme, whether the
 * learner has access, and the account's masked email (so they know which account to log in with).
 * When our order is still pending, Paystack is asked too: "paid at Paystack but not fulfilled"
 * is the case a person must fix.
 */
async function paymentHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('payment', 1200, 15 * 60)
  const url = new URL(req.url ?? '', 'http://localhost')
  const { reference } = parseBody(paymentSchema, { reference: url.searchParams.get('reference') ?? '' })
  const orders = await req.payload.find({ collection: 'orders', where: { reference: { equals: reference } }, depth: 1, limit: 1, overrideAccess: true })
  const order = orders.docs[0] as unknown as
    | { status: string; type: string; amount: number; createdAt?: string; paidAt?: string; course?: unknown; user?: unknown }
    | undefined
  if (!order) return sendSuccess({ found: false })

  const courseId = order.course && typeof order.course === 'object' ? Number((order.course as { id: number }).id) : Number(order.course) || null
  const programme = order.course && typeof order.course === 'object' ? String((order.course as { title?: string }).title ?? '') || null : null
  const userId = order.user && typeof order.user === 'object' ? Number((order.user as { id: number }).id) : Number(order.user) || null
  const userEmail = order.user && typeof order.user === 'object' ? String((order.user as { email?: string }).email ?? '') : ''

  let hasAccess: boolean | null = null
  if (userId && courseId) {
    const enrolments = await req.payload.find({
      collection: 'enrollments',
      where: { and: [{ student: { equals: userId } }, { course: { equals: courseId } }, { status: { in: ['active', 'completed'] } }] },
      limit: 1,
      depth: 0,
      overrideAccess: true,
    })
    hasAccess = enrolments.docs.length > 0
  }

  let gatewayStatus: string | null = null
  if (order.status === 'pending') {
    gatewayStatus = await verifyTransaction(reference)
      .then((result) => String(result.data?.status ?? 'unknown'))
      .catch(() => 'unknown')
  }

  return sendSuccess({
    found: true,
    payment: {
      status: order.status,
      gatewayStatus,
      type: order.type,
      programme,
      amountNaira: Number(order.amount ?? 0),
      createdAt: order.createdAt ?? null,
      paidAt: order.paidAt ?? null,
      hasAccess,
      accountEmail: userEmail ? maskEmail(userEmail) : null,
    },
  })
}

/**
 * POST /api/support/payment/confirm { reference }: when check_payment shows a payment that went
 * through at Paystack (or on our side) but the learner has no access, this confirms it with
 * Paystack and enrols them, the same way the checkout's own verification does.
 */
async function paymentConfirmHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('payment-confirm', 300, 15 * 60)
  const { reference } = parseBody(paymentSchema, await readJsonBody(req))
  const result = await confirmPayment(req.payload, reference)
  return sendSuccess(result)
}

const enrolSchema = z.object({
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().min(7).max(20).optional(),
  programme: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/, 'Use the programme slug'),
  startMonth: z.string().trim().regex(/^(now|\d{4}-\d{2})$/).optional(),
  conversationRef: z.string().trim().min(1).max(100),
})

/** Answers the agent can explain, instead of a generic error. */
const ENROL_REFUSALS: Record<string, string> = {
  unknown_programme: 'unknown_programme',
  no_monthly_plan: 'no_monthly_plan',
  already_owned: 'already_enrolled',
  transfer_unavailable: 'transfer_unavailable',
}

/**
 * POST /api/support/enrol { firstName, lastName, email, phone?, programme, startMonth?, conversationRef }:
 * finds or creates the learner, prices their scholarship monthly plan as checkout does, and returns a
 * one-off Paystack account number for this payment. See lib/chat-enrol.ts.
 */
async function enrolHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('enrol', 600, 15 * 60)
  const body = parseBody(enrolSchema, await readJsonBody(req))
  await agentBudget('enrol-email', 4, 60 * 60, body.email.toLowerCase())
  await agentBudget('enrol-conversation', 6, 60 * 60, body.conversationRef)
  try {
    return sendSuccess({ started: true, ...(await startChatEnrolment(req.payload, body)) })
  } catch (err) {
    if (err instanceof AppError) {
      const known = ENROL_REFUSALS[err.message]
      if (known) return sendSuccess({ started: false, reason: known })
      // Guards from checkout (an existing plan, a missing prerequisite...) carry a learner-facing message.
      if (err.code === 'VALIDATION_ERROR' || err.code === 'ALREADY_EXISTS') return sendSuccess({ started: false, reason: 'not_allowed', message: err.message })
    }
    throw err
  }
}

const teamReportSchema = z.object({
  key: z.string().trim().regex(/^[a-z0-9-]{3,60}$/),
  subject: z.string().trim().min(3).max(150),
  text: z.string().trim().min(1).max(20_000),
})

/** The support agent's reports to the owner (weekly report, self-test failures): one email per key per day. */
async function teamReportHandler(req: PayloadRequest): Promise<Response> {
  requireSupportAgent(req)
  await agentBudget('team-report', 10, 60 * 60)
  const { key, subject, text } = parseBody(teamReportSchema, await readJsonBody(req))
  const sent = await sendOwnerReport(key, subject, text)
  return sendSuccess({ sent })
}

export const supportEndpoints: Endpoint[] = [
  { path: '/support/learner', method: 'get', handler: asyncHandler(learnerHandler) },
  { path: '/support/login-link', method: 'post', handler: asyncHandler(loginLinkHandler) },
  { path: '/support/email-code/start', method: 'post', handler: asyncHandler(codeStartHandler) },
  { path: '/support/email-code/check', method: 'post', handler: asyncHandler(codeCheckHandler) },
  { path: '/support/chat-identity', method: 'get', handler: asyncHandler(chatIdentityHandler) },
  { path: '/support/programmes', method: 'get', handler: asyncHandler(programmesHandler) },
  { path: '/support/offer', method: 'get', handler: asyncHandler(offerHandler) },
  { path: '/support/payment', method: 'get', handler: asyncHandler(paymentHandler) },
  { path: '/support/payment/confirm', method: 'post', handler: asyncHandler(paymentConfirmHandler) },
  { path: '/support/enrol', method: 'post', handler: asyncHandler(enrolHandler) },
  { path: '/support/team-report', method: 'post', handler: asyncHandler(teamReportHandler) },
]
