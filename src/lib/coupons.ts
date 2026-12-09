import type { Payload } from 'payload'
import { sql } from '@payloadcms/db-postgres'
import { AppError } from '../types/index.js'
import { areCouponsEnabled } from './pricing.js'
import { logger } from './logger.js'

/**
 * Year-end coupon: a limited code for the ₦2,500 scholarship plan.
 *
 * The browser only ever sends the code. The server decides whether it works, holds one of the
 * limited places while the learner pays, and counts it once they have paid:
 *
 *   reserved  a place held while the learner pays (released if they never do)
 *   redeemed  a paid use
 *   released  a hold that was given back
 *
 * A place counts against the limit while it is `redeemed`, or `reserved` and not yet expired.
 * Reserving takes a per-coupon lock inside a transaction, so 150 people clicking at once can
 * never take more than the limit.
 */
export type CouponFailure = 'not_found' | 'inactive' | 'not_started' | 'ended' | 'sold_out' | 'already_used' | 'switched_off' | 'wrong_price'

export const COUPON_MESSAGES: Record<CouponFailure, string> = {
  not_found: 'That code is not valid. Check it and try again.',
  inactive: 'That code is no longer available.',
  not_started: 'That code is not active yet.',
  ended: 'That code has ended.',
  sold_out: 'All the coupon places have been taken.',
  already_used: 'You have already used that code.',
  switched_off: 'Coupons are not running right now.',
  wrong_price: 'That code is not valid for this price.',
}

export interface CouponInfo {
  id: number
  code: string
  endsAt: string
  /** The monthly price this coupon gives, before VAT and the Paystack fee. */
  price: number
  maxRedemptions: number
  /** Places still free right now (never below 0). */
  remaining: number
}

export type CouponCheck = { ok: true; coupon: CouponInfo } | { ok: false; reason: CouponFailure; message: string }

const fail = (reason: CouponFailure): CouponCheck => ({ ok: false, reason, message: COUPON_MESSAGES[reason] })

/** Learners can type the code in any case, with stray spaces. Returns null for anything that cannot be a code. */
export function normalizeCouponCode(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const code = input.trim().toUpperCase()
  return /^[A-Z0-9_-]{4,32}$/.test(code) ? code : null
}

export function reservationMinutes(): number {
  const value = Number(process.env.COUPON_RESERVATION_MINUTES ?? 45)
  return Number.isFinite(value) && value >= 5 && value <= 24 * 60 ? value : 45
}

interface CouponRow {
  id: number
  code: string
  isActive?: boolean | null
  startsAt: string
  endsAt: string
  price: number
  maxRedemptions: number
}

type SQLQuery = ReturnType<typeof sql>
interface Executor { execute: (query: SQLQuery) => Promise<{ rows: Array<Record<string, unknown>> }> }
interface Drizzle extends Executor { transaction: <T>(run: (tx: Executor) => Promise<T>) => Promise<T> }

function drizzleOf(payload: Payload): Drizzle {
  return (payload.db as unknown as { drizzle: Drizzle }).drizzle
}

/** Pure rule: is the coupon usable at `now`, ignoring how many places are left? */
export function couponWindowFailure(coupon: Pick<CouponRow, 'isActive' | 'startsAt' | 'endsAt'>, now: number): CouponFailure | null {
  if (coupon.isActive === false) return 'inactive'
  if (Date.parse(coupon.startsAt) > now) return 'not_started'
  if (Date.parse(coupon.endsAt) <= now) return 'ended'
  return null
}

async function findCoupon(payload: Payload, code: string): Promise<CouponRow | null> {
  const result = await payload.find({ collection: 'scholarship-coupons', where: { code: { equals: code } }, limit: 1, depth: 0, overrideAccess: true })
  return (result.docs[0] as unknown as CouponRow | undefined) ?? null
}

async function livePlaces(executor: Executor, couponId: number, now: Date): Promise<number> {
  const result = await executor.execute(sql`
    SELECT count(*)::int AS used FROM coupon_redemptions
    WHERE coupon_id = ${couponId}
      AND (status = 'redeemed' OR (status = 'reserved' AND reserved_until > ${now.toISOString()}::timestamptz))
  `)
  return Number(result.rows[0]?.used ?? 0)
}

/**
 * Whether a code works for this learner right now, without holding a place. For showing the
 * price and the "places left" count; checkout re-checks and reserves in `reserveCoupon`.
 */
export async function checkCoupon(payload: Payload, rawCode: unknown, userId?: number, now = Date.now()): Promise<CouponCheck> {
  if (!(await areCouponsEnabled(payload))) return fail('switched_off')
  const code = normalizeCouponCode(rawCode)
  if (!code) return fail('not_found')
  const coupon = await findCoupon(payload, code)
  if (!coupon) return fail('not_found')
  const windowFailure = couponWindowFailure(coupon, now)
  if (windowFailure) return fail(windowFailure)
  const executor = drizzleOf(payload)
  const used = await livePlaces(executor, coupon.id, new Date(now))
  if (userId !== undefined) {
    const mine = await executor.execute(sql`SELECT 1 FROM coupon_redemptions WHERE coupon_id = ${coupon.id} AND user_id = ${userId} AND status = 'redeemed' LIMIT 1`)
    if (mine.rows.length) return fail('already_used')
  }
  const remaining = Math.max(0, Number(coupon.maxRedemptions) - used)
  // A learner who is already holding a place can still finish paying even when the count has reached the limit.
  if (remaining === 0 && !(userId !== undefined && (await holdsPlace(executor, coupon.id, userId)))) return fail('sold_out')
  return { ok: true, coupon: { id: coupon.id, code: coupon.code, endsAt: coupon.endsAt, price: Number(coupon.price), maxRedemptions: Number(coupon.maxRedemptions), remaining } }
}

async function holdsPlace(executor: Executor, couponId: number, userId: number): Promise<boolean> {
  const result = await executor.execute(sql`SELECT 1 FROM coupon_redemptions WHERE coupon_id = ${couponId} AND user_id = ${userId} AND status = 'reserved' LIMIT 1`)
  return result.rows.length > 0
}

export interface Reservation {
  redemptionId: number
  couponId: number
  code: string
}

/**
 * Holds one place for this learner and returns it, or throws a clear error. Safe to call twice
 * (a learner retrying checkout re-uses their own hold instead of taking a second place).
 */
export async function reserveCoupon(
  payload: Payload,
  input: { code: unknown; userId: number; planId: number; planPrice: number; now?: number },
): Promise<Reservation> {
  const now = input.now ?? Date.now()
  if (!(await areCouponsEnabled(payload))) throw new AppError('VALIDATION_ERROR', COUPON_MESSAGES.switched_off)
  const code = normalizeCouponCode(input.code)
  if (!code) throw new AppError('VALIDATION_ERROR', COUPON_MESSAGES.not_found)
  const coupon = await findCoupon(payload, code)
  if (!coupon) throw new AppError('VALIDATION_ERROR', COUPON_MESSAGES.not_found)
  const reservedUntil = new Date(now + reservationMinutes() * 60_000).toISOString()

  return drizzleOf(payload).transaction(async (tx) => {
    // One lock per coupon: reservations for the same code are decided one at a time.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(7001, ${coupon.id})`)
    const current = await tx.execute(sql`
      SELECT is_active, starts_at, ends_at, price, max_redemptions FROM scholarship_coupons WHERE id = ${coupon.id}
    `)
    const row = current.rows[0]
    if (!row) throw new AppError('VALIDATION_ERROR', COUPON_MESSAGES.not_found)
    const windowFailure = couponWindowFailure(
      { isActive: row.is_active as boolean | null, startsAt: new Date(row.starts_at as string | Date).toISOString(), endsAt: new Date(row.ends_at as string | Date).toISOString() },
      now,
    )
    if (windowFailure) throw new AppError('VALIDATION_ERROR', COUPON_MESSAGES[windowFailure])
    // The code gives one price; it cannot be used on a plan at any other price.
    if (Number(row.price) !== Number(input.planPrice)) throw new AppError('VALIDATION_ERROR', COUPON_MESSAGES.wrong_price)

    const mine = await tx.execute(sql`
      SELECT id, status FROM coupon_redemptions
      WHERE coupon_id = ${coupon.id} AND user_id = ${input.userId} AND status IN ('reserved', 'redeemed') LIMIT 1
    `)
    const existing = mine.rows[0]
    if (existing?.status === 'redeemed') throw new AppError('VALIDATION_ERROR', COUPON_MESSAGES.already_used)
    if (existing) {
      await tx.execute(sql`
        UPDATE coupon_redemptions SET reserved_until = ${reservedUntil}::timestamptz, plan_id = ${input.planId}, order_id = NULL, updated_at = now()
        WHERE id = ${Number(existing.id)}
      `)
      return { redemptionId: Number(existing.id), couponId: coupon.id, code: coupon.code }
    }

    const used = await livePlaces(tx, coupon.id, new Date(now))
    if (used >= Number(row.max_redemptions)) throw new AppError('VALIDATION_ERROR', COUPON_MESSAGES.sold_out)
    const inserted = await tx.execute(sql`
      INSERT INTO coupon_redemptions (coupon_id, user_id, plan_id, status, reserved_until)
      VALUES (${coupon.id}, ${input.userId}, ${input.planId}, 'reserved', ${reservedUntil}::timestamptz)
      RETURNING id
    `)
    return { redemptionId: Number(inserted.rows[0]!.id), couponId: coupon.id, code: coupon.code }
  })
}

/** Links the held place to the order that will pay for it. */
export async function attachOrder(payload: Payload, redemptionId: number, orderId: number): Promise<void> {
  await drizzleOf(payload).execute(sql`UPDATE coupon_redemptions SET order_id = ${orderId}, updated_at = now() WHERE id = ${redemptionId} AND status = 'reserved'`)
}

/** Gives a held place back straight away (checkout failed before the learner could pay). */
export async function releaseReservation(payload: Payload, redemptionId: number): Promise<void> {
  await drizzleOf(payload).execute(sql`UPDATE coupon_redemptions SET status = 'released', updated_at = now() WHERE id = ${redemptionId} AND status = 'reserved'`)
}

/**
 * A paid order turns its held place into a paid use (`redemptionHint` is the id the order recorded at checkout). If the hold had already expired and been
 * given back (a slow bank transfer), the payment is honoured anyway: the learner paid the coupon
 * price for a place they were promised, so they get it even if that takes the count past the limit.
 */
export async function redeemForOrder(payload: Payload, orderId: number, redemptionHint?: number | null): Promise<'redeemed' | 'already_redeemed' | 'none'> {
  const executor = drizzleOf(payload)
  return executor.transaction(async (tx) => {
    // A learner who started checkout twice has one held place that points at the newer order; the
    // older order records the same redemption id, so paying either one redeems it.
    const found = await tx.execute(sql`
      SELECT id, coupon_id, user_id, status FROM coupon_redemptions
      WHERE order_id = ${orderId} OR id = ${redemptionHint ?? -1}
      ORDER BY (order_id = ${orderId}) DESC LIMIT 1
    `)
    const row = found.rows[0]
    if (!row) return 'none'
    if (row.status === 'redeemed') return 'already_redeemed'
    await tx.execute(sql`SELECT pg_advisory_xact_lock(7001, ${Number(row.coupon_id)})`)
    if (row.status === 'released') {
      // Another live hold by the same learner would clash with the unique rule; the paid order wins.
      await tx.execute(sql`
        UPDATE coupon_redemptions SET status = 'released', updated_at = now()
        WHERE coupon_id = ${Number(row.coupon_id)} AND user_id = ${Number(row.user_id)} AND status = 'reserved' AND id <> ${Number(row.id)}
      `)
      logger.warn({ orderId, redemptionId: row.id }, 'coupon_paid_after_hold_expired')
    }
    await tx.execute(sql`UPDATE coupon_redemptions SET status = 'redeemed', redeemed_at = now(), updated_at = now() WHERE id = ${Number(row.id)}`)
    return 'redeemed'
  })
}

/** Gives back holds that expired without a payment. Never touches a hold whose order has been paid. */
export async function releaseExpiredReservations(payload: Payload, now = Date.now()): Promise<number> {
  const result = await drizzleOf(payload).execute(sql`
    UPDATE coupon_redemptions r SET status = 'released', updated_at = now()
    WHERE r.status = 'reserved' AND r.reserved_until < ${new Date(now).toISOString()}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = r.order_id AND o.status = 'success')
    RETURNING r.id
  `)
  return result.rows.length
}

export interface FeaturedCoupon {
  code: string
  endsAt: string
  /** Places left right now. */
  remaining: number
}

let featuredCache: { at: number; value: FeaturedCoupon | null } | null = null

/**
 * The coupon to mention in announcement emails: the usable one that ends soonest (so the nearest
 * deadline is the one people hear about), or null when there is none or every place is taken.
 * Cached for 30 seconds so an hourly email run does not repeat the lookup for every message.
 */
export async function featuredCoupon(payload: Payload, now = Date.now()): Promise<FeaturedCoupon | null> {
  // The master switch is read every time: turning coupons off must stop the emails at once, not after the cache.
  if (!(await areCouponsEnabled(payload))) return null
  if (featuredCache && Math.abs(now - featuredCache.at) < 30_000) return featuredCache.value
  const iso = new Date(now).toISOString()
  const result = await payload.find({
    collection: 'scholarship-coupons',
    where: { and: [{ isActive: { equals: true } }, { startsAt: { less_than_equal: iso } }, { endsAt: { greater_than: iso } }] },
    sort: 'endsAt',
    limit: 10,
    depth: 0,
    overrideAccess: true,
  })
  let value: FeaturedCoupon | null = null
  for (const doc of result.docs as unknown as CouponRow[]) {
    const check = await checkCoupon(payload, doc.code, undefined, now)
    if (check.ok) { value = { code: check.coupon.code, endsAt: check.coupon.endsAt, remaining: check.coupon.remaining }; break }
  }
  featuredCache = { at: now, value }
  return value
}

/** For tests: forget the cached featured coupon. */
export function resetFeaturedCouponCache(): void {
  featuredCache = null
}
