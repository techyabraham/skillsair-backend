import crypto from 'node:crypto'
import type { Payload } from 'payload'
import { AppError } from '../types/index.js'
import { logger } from './logger.js'
import { sanitizeText } from '../utils/sanitize.js'
import { generatePaystackReference } from '../utils/generate-code.js'
import { createTransferCharge } from './paystack.js'
import { buildOffer, findPublishedCourseBySlug } from './offers.js'
import { findLeadByEmail, findLeadByPhone, normalizePhone, scoreLeadEvent, type LeadDoc } from './leads.js'
import { requirePrerequisites } from './prerequisites.js'
import { ownsCourseForever } from './course-access.js'
import { assertManualRenewalAllowed, assertNoCurrentSubscription, findRenewableManualSubscription } from './subscription-guards.js'
import { prepareSubscriptionCheckout, rollbackCheckout, type CheckoutPlan, type PreparedCheckout } from './subscription-checkout.js'
import { attachOrder } from './coupons.js'
import { maskEmail } from './support.js'

/**
 * Enrolment inside the support chat (WhatsApp or website). The learner gives their programme,
 * name and email; this finds or creates their SkillsAir account, prices the order exactly as the
 * offer page and checkout do (scholarship monthly plan, bank-transfer billing), and asks Paystack
 * for a one-off account number (Pay with Transfer). Paying the exact amount fires charge.success
 * for this order's reference and the existing webhook enrols them: nothing here grants access.
 */

/** How long the account number stays valid (Paystack allows 15 minutes to 8 hours). */
export const TRANSFER_WINDOW_MINUTES = 6 * 60

export interface ChatEnrolInput {
  firstName: string
  lastName: string
  email: string
  phone?: string | null
  programme: string
  startMonth?: string | null
  conversationRef: string
}

export interface ChatEnrolResult {
  reference: string
  programme: string
  amountNaira: number
  breakdown: { price: number; vat: number; fee: number }
  accountNumber: string
  accountName: string
  bankName: string
  expiresAt: string
  startsAt: string | null
  renewal: boolean
  newAccount: boolean
  userId: number
  accountEmail: string
}

interface UserRow {
  id: number
  email: string
  firstName: string
}

/** The learner's account: the one with this email, or a new one (they set a password from email after paying). */
async function findOrCreateLearner(payload: Payload, input: ChatEnrolInput, phone: string | null): Promise<{ user: UserRow; created: boolean }> {
  const email = input.email.trim().toLowerCase()
  const existing = await payload.find({ collection: 'users', where: { email: { equals: email } }, limit: 1, depth: 0, overrideAccess: true })
  if (existing.docs[0]) return { user: existing.docs[0] as unknown as UserRow, created: false }

  const created = (await payload.create({
    collection: 'users',
    data: {
      email,
      // Never shown or sent anywhere: the learner sets their own password from the reset email.
      password: `${crypto.randomBytes(24).toString('base64url')}Aa1!`,
      firstName: sanitizeText(input.firstName),
      lastName: sanitizeText(input.lastName),
      ...(phone ? { phone } : {}),
      role: 'student',
      isStudent: true,
    },
    overrideAccess: true,
  })) as unknown as UserRow
  return { user: created, created: true }
}

/** Keeps the applicant record (lead) in step: lead tracking, scoring and later phone lookups rely on it. */
async function linkLead(payload: Payload, user: UserRow, input: ChatEnrolInput, phone: string | null, courseId: number, created: boolean): Promise<void> {
  try {
    const now = new Date().toISOString()
    let lead: LeadDoc | null = await findLeadByEmail(payload, user.email)
    if (!lead && phone) lead = await findLeadByPhone(payload, phone)
    if (lead) {
      await payload.update({
        collection: 'leads',
        id: lead.id,
        data: {
          user: user.id,
          course: courseId,
          lastEventAt: now,
          ...(phone && !lead.phone ? { phone } : {}),
          ...(created ? scoreLeadEvent(lead, { type: 'account_created' }) : {}),
        },
        depth: 0,
        overrideAccess: true,
      })
      return
    }
    if (!phone) return
    await payload.create({
      collection: 'leads',
      data: {
        firstName: sanitizeText(input.firstName),
        email: user.email,
        phone,
        source: 'other',
        status: 'new',
        course: courseId,
        user: user.id,
        notes: 'Enrolled through the support chat',
        marketingConsent: false,
        lastEventAt: now,
      },
      depth: 0,
      overrideAccess: true,
    })
  } catch (err) {
    logger.error({ err, userId: user.id }, 'chat_enrol_lead_link_failed')
  }
}

export async function startChatEnrolment(payload: Payload, input: ChatEnrolInput, now = Date.now()): Promise<ChatEnrolResult> {
  const phone = input.phone ? normalizePhone(input.phone) : null
  const course = await findPublishedCourseBySlug(payload, input.programme)
  if (!course) throw new AppError('NOT_FOUND', 'unknown_programme')

  const { user, created } = await findOrCreateLearner(payload, input, phone)
  await linkLead(payload, user, input, phone, course.id, created)

  const offer = await buildOffer(payload, course, user.id, { now })
  if (!offer.scholarshipPlanId) throw new AppError('VALIDATION_ERROR', 'no_monthly_plan')
  const plan = (await payload.findByID({ collection: 'plans', id: offer.scholarshipPlanId, depth: 0, overrideAccess: true })) as unknown as CheckoutPlan

  await requirePrerequisites(payload, user.id, course.id)
  const enrolment = await payload.find({ collection: 'enrollments', where: { and: [{ student: { equals: user.id } }, { course: { equals: course.id } }] }, limit: 1, overrideAccess: true })
  if (await ownsCourseForever(payload, enrolment.docs[0], user.id)) throw new AppError('ALREADY_EXISTS', 'already_owned')

  // A learner on a month-by-month plan pays for their next month; anyone else starts a new plan.
  let renewsSubscriptionId: number | undefined
  const renewable = await findRenewableManualSubscription(payload, user.id, course.id, now)
  if (renewable) {
    assertManualRenewalAllowed(renewable, 'manual')
    renewsSubscriptionId = renewable.id
  } else {
    await assertNoCurrentSubscription(payload, user.id, course.id)
  }

  let prepared: PreparedCheckout | null = null
  let orderId: number | null = null
  try {
    prepared = await prepareSubscriptionCheckout(payload, {
      plan,
      userId: user.id,
      billing: 'manual',
      startChoice: renewsSubscriptionId ? undefined : input.startMonth ?? 'now',
      now,
    })
    const amount = prepared.charge.total
    const reference = generatePaystackReference('subscription', user.id)
    const order = await payload.create({
      collection: 'orders',
      data: {
        user: user.id,
        type: 'subscription',
        course: course.id,
        plan: plan.id,
        amount,
        currency: 'NGN',
        status: 'pending',
        reference,
        metadata: {
          ...prepared.metadata,
          paymentMethod: 'bank_transfer',
          billing: 'manual',
          channel: 'support_chat',
          supportConversation: input.conversationRef,
          ...(renewsSubscriptionId ? { renewsSubscriptionId } : {}),
        },
      },
      overrideAccess: true,
    })
    orderId = Number(order.id)
    if (prepared.reservation) await attachOrder(payload, prepared.reservation.redemptionId, Number(order.id))

    const expiresAt = new Date(now + TRANSFER_WINDOW_MINUTES * 60_000).toISOString()
    const charge = await createTransferCharge({
      email: user.email,
      amount: Math.round(amount * 100),
      reference,
      bank_transfer: { account_expires_at: expiresAt },
      metadata: {
        userId: user.id,
        type: 'subscription',
        orderId: order.id,
        courseId: course.id,
        planId: plan.id,
        description: plan.name ?? course.title,
        paymentMethod: 'bank_transfer',
        billing: 'manual',
        channel: 'support_chat',
        ...(renewsSubscriptionId ? { renewsSubscriptionId } : {}),
        ...(prepared.startsAt ? { startsAt: prepared.startsAt } : {}),
      },
    })
    const data = charge.data
    // The webhook finds the order by reference; keep whatever reference Paystack used.
    if (data.reference && data.reference !== reference) {
      await payload.update({ collection: 'orders', id: order.id, data: { reference: data.reference }, overrideAccess: true })
    }
    if (!data.account_number) throw new AppError('INTERNAL_ERROR', 'transfer_unavailable')

    return {
      reference: data.reference || reference,
      programme: course.title,
      amountNaira: amount,
      breakdown: { price: prepared.charge.price, vat: prepared.charge.vat, fee: prepared.charge.fee },
      accountNumber: data.account_number,
      accountName: data.account_name,
      bankName: data.bank?.name ?? '',
      expiresAt: data.account_expires_at || expiresAt,
      startsAt: prepared.startsAt,
      renewal: Boolean(renewsSubscriptionId),
      newAccount: created,
      userId: user.id,
      accountEmail: maskEmail(user.email),
    }
  } catch (err) {
    await rollbackCheckout(payload, prepared)
    // No account number was issued, so nobody can pay this order: close it.
    if (orderId) await payload.update({ collection: 'orders', id: orderId, data: { status: 'failed' }, overrideAccess: true }).catch(() => undefined)
    throw err
  }
}
