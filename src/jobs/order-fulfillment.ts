import { jobScheduler } from './scheduler.js'

const cron = jobScheduler('order-fulfillment')
import { getPayload } from 'payload'
import type { SanitizedConfig } from 'payload'
import { fulfillOrder } from '../lib/order-fulfillment.js'
import { logger } from '../lib/logger.js'
import { scheduleAllPendingDeferredBilling } from '../lib/deferred-billing.js'
import { releaseExpiredReservations } from '../lib/coupons.js'

export function registerOrderFulfillmentJob(config: Promise<SanitizedConfig> | SanitizedConfig): void {
  cron.schedule('*/5 * * * *', async () => {
    try {
      const payload = await getPayload({ config })
      const orders = await payload.find({ collection: 'orders', where: { and: [{ status: { equals: 'success' } }, { fulfilledAt: { exists: false } }] }, limit: 100, depth: 0, overrideAccess: true })
      for (const order of orders.docs) {
        try { await fulfillOrder(payload, order.id) }
        catch (err) { logger.error({ err, orderId: order.id }, 'order_fulfillment_retry_failed') }
      }
      // Card learners who chose a later start: keep trying until Paystack's monthly billing is set up.
      await scheduleAllPendingDeferredBilling(payload).catch((err: unknown) => logger.error({ err }, 'deferred_billing_job_failed'))
      // Coupon places held by checkouts that were never paid go back after their hold expires.
      const released = await releaseExpiredReservations(payload).catch((err: unknown) => { logger.error({ err }, 'coupon_release_job_failed'); return 0 })
      if (released) logger.info({ released }, 'coupon_reservations_released')
    } catch (err) { logger.error({ err }, 'order_fulfillment_job_failed') }
  })
}
