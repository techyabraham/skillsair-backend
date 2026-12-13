import type { Payload } from 'payload'
import { verifyTransaction } from './paystack.js'
import { fulfillOrder } from './order-fulfillment.js'
import { logger } from './logger.js'

export type ConfirmOutcome =
  | 'already_active' // paid and already fulfilled: nothing to do
  | 'fulfilled_now' // paid (our record or Paystack) and fulfilled by this call
  | 'not_paid' // Paystack doesn't show a successful payment
  | 'mismatch' // Paystack shows a payment, but not for this order's amount/currency/reference
  | 'not_found'

interface OrderDoc {
  id: number
  status: 'pending' | 'success' | 'failed' | 'refunded'
  amount: number
  currency: string
  fulfilledAt?: string | null
}

/**
 * Confirms one payment against Paystack and gives the learner what they paid for, exactly as
 * GET /api/payments/verify/:reference does after checkout (same checks: reference, amount and
 * currency must match). For the support agent: Paystack is the only proof accepted, never a
 * receipt screenshot. Safe to repeat.
 */
export async function confirmPayment(payload: Payload, reference: string): Promise<{ outcome: ConfirmOutcome; gatewayStatus?: string }> {
  const orders = await payload.find({ collection: 'orders', where: { reference: { equals: reference } }, limit: 1, depth: 0, overrideAccess: true })
  const order = orders.docs[0] as unknown as OrderDoc | undefined
  if (!order) return { outcome: 'not_found' }

  if (order.status === 'success') {
    const wasFulfilled = Boolean(order.fulfilledAt)
    await fulfillOrder(payload, order.id)
    return { outcome: wasFulfilled ? 'already_active' : 'fulfilled_now' }
  }
  if (order.status === 'refunded') return { outcome: 'not_paid', gatewayStatus: 'refunded' }

  const verification = await verifyTransaction(reference)
  const data = verification.data
  if (data.status !== 'success') return { outcome: 'not_paid', gatewayStatus: String(data.status ?? 'unknown') }
  if (data.reference !== reference || data.amount !== Math.round(order.amount * 100) || data.currency !== order.currency) {
    logger.error({ orderId: order.id, reference }, 'support_confirm_payment_mismatch')
    return { outcome: 'mismatch', gatewayStatus: 'success' }
  }
  await payload.update({
    collection: 'orders',
    id: order.id,
    data: { status: 'success', paystackTransactionId: String(data.id), paidAt: data.paid_at ?? new Date().toISOString() },
    overrideAccess: true,
  })
  await fulfillOrder(payload, order.id)
  logger.info({ orderId: order.id }, 'support_confirm_payment_fulfilled')
  return { outcome: 'fulfilled_now', gatewayStatus: 'success' }
}
