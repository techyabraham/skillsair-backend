import crypto from 'node:crypto'
import type { Payload, PayloadRequest } from 'payload'
import { AppError } from '../types/index.js'
import { logSecurityEvent } from './logger.js'
import { findLeadByPhone, normalizePhone, relationId } from './leads.js'
import { redis } from './redis.js'

/**
 * The support agent (the skillsair-support-agent service behind Chatwoot) calls /api/support/*
 * server to server with SUPPORT_API_TOKEN. It only ever sees the minimum a support reply needs:
 * no full email address, phone number, card details or payment provider codes.
 */

const MIN_TOKEN_LENGTH = 32

export function supportApiEnabled(): boolean {
  return (process.env.SUPPORT_API_TOKEN ?? '').length >= MIN_TOKEN_LENGTH
}

/** Constant-time check of the Authorization: Bearer header against SUPPORT_API_TOKEN. */
export function isSupportAgentToken(header: string | null): boolean {
  const secret = process.env.SUPPORT_API_TOKEN ?? ''
  if (secret.length < MIN_TOKEN_LENGTH || !header?.startsWith('Bearer ')) return false
  const presented = Buffer.from(header.slice('Bearer '.length).trim())
  const expected = Buffer.from(secret)
  return presented.length === expected.length && crypto.timingSafeEqual(presented, expected)
}

export function requireSupportAgent(req: PayloadRequest): void {
  if (!supportApiEnabled()) throw new AppError('FEATURE_DISABLED', 'The support API is not configured')
  if (!isSupportAgentToken(req.headers.get('authorization'))) {
    logSecurityEvent('invalid_token', { path: req.url, source: 'support_api' })
    throw new AppError('AUTH_REQUIRED', 'Authentication is required for this action')
  }
}

/** "adaeze.o@gmail.com" -> "ad****@gmail.com": enough for a learner to recognise their own address. */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@')
  if (!domain) return '****'
  return `${local.slice(0, Math.min(2, local.length))}****@${domain}`
}

const SITE_URL = (process.env.FRONTEND_URL ?? 'https://skillsair.com').replace(/\/$/, '')

interface UserDoc {
  id: number
  email: string
  firstName: string
  isActive?: boolean | null
  createdAt?: string
}

interface CourseRef {
  id: number
  title?: string
  slug?: string
}

function courseTitle(value: unknown): string | null {
  if (value && typeof value === 'object' && 'title' in value) return String((value as CourseRef).title ?? '') || null
  return null
}

function courseSlug(value: unknown): string | null {
  if (value && typeof value === 'object' && 'slug' in value) return String((value as CourseRef).slug ?? '') || null
  return null
}

export interface LearnerSummary {
  userId: number
  firstName: string
  maskedEmail: string
  accountActive: boolean
  joinedAt: string | null
  enrolments: Array<{ programme: string | null; status: string; progressPercent: number; enrolledAt: string | null; completedAt: string | null; learnUrl: string | null }>
  subscriptions: Array<{ programme: string | null; status: string; currentPeriodEnd: string | null; cancelledAt: string | null; payment: string | null }>
  recentOrders: Array<{ reference: string; type: string; status: string; amountNaira: number; programme: string | null; createdAt: string | null; paidAt: string | null }>
  certificates: Array<{ programme: string | null; code: string; issuedAt: string | null; verifyUrl: string }>
  certificateEntitlements: Array<{ programme: string | null; status: string; paidAt: string | null }>
  links: { dashboard: string; forgotPassword: string; subscription: string; orders: string; certificates: string }
}

/** Everything a support reply may say about one learner's account. */
export async function buildLearnerSummary(payload: Payload, userId: number): Promise<LearnerSummary | null> {
  const user = (await payload.findByID({ collection: 'users', id: userId, depth: 0, overrideAccess: true }).catch(() => null)) as unknown as UserDoc | null
  if (!user) return null

  const byStudent = { student: { equals: userId } }
  const byUser = { user: { equals: userId } }
  const [enrolments, subscriptions, orders, certificates, entitlements] = await Promise.all([
    payload.find({ collection: 'enrollments', where: byStudent, depth: 1, limit: 20, sort: '-enrolledAt', overrideAccess: true }),
    payload.find({ collection: 'subscriptions', where: byUser, depth: 1, limit: 20, sort: '-updatedAt', overrideAccess: true }),
    payload.find({ collection: 'orders', where: byUser, depth: 1, limit: 5, sort: '-createdAt', overrideAccess: true }),
    payload.find({ collection: 'certificates', where: byStudent, depth: 1, limit: 20, sort: '-issuedAt', overrideAccess: true }),
    payload.find({ collection: 'certificate-entitlements', where: byStudent, depth: 1, limit: 20, sort: '-updatedAt', overrideAccess: true }),
  ])

  const docs = <T>(result: { docs: unknown[] }) => result.docs as unknown as T[]

  return {
    userId: user.id,
    firstName: user.firstName,
    maskedEmail: maskEmail(user.email),
    accountActive: user.isActive !== false,
    joinedAt: user.createdAt ?? null,
    enrolments: docs<Record<string, unknown>>(enrolments).map((doc) => {
      const slug = courseSlug(doc.course)
      return {
        programme: courseTitle(doc.course),
        status: String(doc.status ?? ''),
        progressPercent: Number(doc.progressPercent ?? 0),
        enrolledAt: (doc.enrolledAt as string | undefined) ?? null,
        completedAt: (doc.completedAt as string | undefined) ?? null,
        learnUrl: slug ? `${SITE_URL}/dashboard/courses/${slug}/learn` : null,
      }
    }),
    subscriptions: docs<Record<string, unknown>>(subscriptions).map((doc) => ({
      programme: courseTitle(doc.course),
      status: String(doc.status ?? ''),
      currentPeriodEnd: (doc.currentPeriodEnd as string | undefined) ?? null,
      cancelledAt: (doc.cancelledAt as string | undefined) ?? null,
      // Card plans renew themselves; transfer/OPay plans are paid month by month.
      payment: doc.paystackSubscriptionCode ? 'card_auto_renew' : 'monthly_manual',
    })),
    recentOrders: docs<Record<string, unknown>>(orders).map((doc) => ({
      reference: String(doc.reference ?? ''),
      type: String(doc.type ?? ''),
      status: String(doc.status ?? ''),
      amountNaira: Number(doc.amount ?? 0),
      programme: courseTitle(doc.course),
      createdAt: (doc.createdAt as string | undefined) ?? null,
      paidAt: (doc.paidAt as string | undefined) ?? null,
    })),
    certificates: docs<Record<string, unknown>>(certificates).map((doc) => ({
      programme: courseTitle(doc.course),
      code: String(doc.certificateCode ?? ''),
      issuedAt: (doc.issuedAt as string | undefined) ?? null,
      verifyUrl: `${SITE_URL}/certificates/verify/${encodeURIComponent(String(doc.certificateCode ?? ''))}`,
    })),
    certificateEntitlements: docs<Record<string, unknown>>(entitlements).map((doc) => ({
      programme: courseTitle(doc.course),
      status: String(doc.status ?? ''),
      paidAt: (doc.paidAt as string | undefined) ?? null,
    })),
    links: {
      dashboard: `${SITE_URL}/dashboard`,
      forgotPassword: `${SITE_URL}/forgot-password`,
      subscription: `${SITE_URL}/dashboard/subscription`,
      orders: `${SITE_URL}/dashboard/orders`,
      certificates: `${SITE_URL}/dashboard/certificates`,
    },
  }
}

/**
 * Learners' phone numbers are encrypted on their user record, so a WhatsApp number is matched
 * through the applicant (lead) record, which keeps a hash of it: the lead's linked account, or
 * the account with the lead's email address.
 */
export async function findUserIdByPhone(payload: Payload, rawPhone: string): Promise<number | null> {
  const e164 = normalizePhone(rawPhone)
  if (!e164) return null
  const lead = await findLeadByPhone(payload, e164)
  if (!lead) return null
  const linked = relationId(lead.user)
  if (linked) return linked
  if (!lead.email || lead.email.endsWith('.invalid')) return null
  const users = await payload.find({ collection: 'users', where: { email: { equals: lead.email.toLowerCase() } }, limit: 1, depth: 0, overrideAccess: true })
  return users.docs[0] ? Number(users.docs[0].id) : null
}

export async function findUserByEmail(payload: Payload, email: string): Promise<UserDoc | null> {
  const users = await payload.find({ collection: 'users', where: { email: { equals: email.trim().toLowerCase() } }, limit: 1, depth: 0, overrideAccess: true })
  return (users.docs[0] as unknown as UserDoc | undefined) ?? null
}

// ── One-time email codes ────────────────────────────────────────────────────────────────────────
// A WhatsApp user with a username may reach us with no phone number (only a business-scoped ID),
// and website visitors may not be signed in. Before the agent shares any account detail with them,
// it proves they own the account's email address: a 6-digit code, emailed, valid 10 minutes,
// 5 tries, tied to the one chat conversation that asked for it.

export const CODE_TTL_SECONDS = 10 * 60
export const CODE_MAX_ATTEMPTS = 5

function codeKey(conversationRef: string, email: string): string {
  const id = crypto.createHash('sha256').update(`${conversationRef}|${email.trim().toLowerCase()}`).digest('hex').slice(0, 40)
  return `support:code:${id}`
}

function hashCode(code: string, key: string): string {
  return crypto.createHmac('sha256', process.env.SUPPORT_API_TOKEN ?? '').update(`${key}|${code}`).digest('hex')
}

export function generateCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
}

/** Stores a fresh code for this conversation and email, replacing any earlier one. */
export async function storeEmailCode(conversationRef: string, email: string, code: string): Promise<void> {
  const key = codeKey(conversationRef, email)
  await redis.set(key, JSON.stringify({ hash: hashCode(code, key), attempts: 0 }), 'EX', CODE_TTL_SECONDS)
}

export type CodeCheck = 'ok' | 'wrong' | 'expired' | 'locked'

/** Checks a code. A correct code is used up; after 5 wrong tries the code is gone. */
export async function checkEmailCode(conversationRef: string, email: string, code: string): Promise<CodeCheck> {
  const key = codeKey(conversationRef, email)
  const raw = await redis.get(key)
  if (!raw) return 'expired'
  const stored = JSON.parse(raw) as { hash: string; attempts: number }
  if (stored.attempts >= CODE_MAX_ATTEMPTS) {
    await redis.del(key)
    return 'locked'
  }
  const expected = Buffer.from(stored.hash)
  const actual = Buffer.from(hashCode(code.trim(), key))
  if (expected.length === actual.length && crypto.timingSafeEqual(expected, actual)) {
    await redis.del(key)
    return 'ok'
  }
  const attempts = stored.attempts + 1
  if (attempts >= CODE_MAX_ATTEMPTS) {
    await redis.del(key)
    return 'locked'
  }
  const ttl = await redis.ttl(key)
  await redis.set(key, JSON.stringify({ hash: stored.hash, attempts }), 'EX', Math.max(ttl, 1))
  return 'wrong'
}

// ── Website chat identity ───────────────────────────────────────────────────────────────────────

/** The Chatwoot contact identifier for a signed-in learner. The agent parses it back with parseChatIdentifier. */
export function chatIdentifier(userId: number): string {
  return `skillsair-user-${userId}`
}

/** HMAC-SHA256 of the identifier with the website inbox's identity-validation token, as Chatwoot expects. */
export function chatIdentifierHash(identifier: string, token: string): string {
  return crypto.createHmac('sha256', token).update(identifier).digest('hex')
}
