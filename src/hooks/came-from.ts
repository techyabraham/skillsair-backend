import type { CollectionBeforeChangeHook } from 'payload'
import { cameFromForUser, findLeadForCameFrom, hasCameFrom, legacyLeadCameFrom, mergeCameFrom, pickCameFrom } from '../lib/came-from.js'
import { logger } from '../lib/logger.js'

/**
 * Where they came from (docs/SOURCES.md), filled on create when the request didn't carry it:
 * an account from its applicant record, an order from its account, an enrolment from the order
 * that paid for it (else its account). Never fails the save.
 */

function relationId(value: unknown): number | string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'object' && 'id' in (value as Record<string, unknown>)) return (value as { id: number | string }).id
  return value as number | string
}

export const userCameFrom: CollectionBeforeChangeHook = async ({ data, operation, req }) => {
  if (operation !== 'create' || !data || hasCameFrom(data)) return data
  try {
    const email = typeof data.email === 'string' ? data.email : null
    const lead = await findLeadForCameFrom(req.payload, null, email)
    if (lead) mergeCameFrom(data, hasCameFrom(lead) ? pickCameFrom(lead) : legacyLeadCameFrom(lead as Parameters<typeof legacyLeadCameFrom>[0]))
  } catch (err) {
    logger.warn({ err }, 'came_from_user_failed')
  }
  return data
}

export const orderCameFrom: CollectionBeforeChangeHook = async ({ data, operation, req }) => {
  if (operation !== 'create' || !data || hasCameFrom(data)) return data
  try {
    const userId = relationId(data.user)
    if (userId !== null) mergeCameFrom(data, await cameFromForUser(req.payload, userId))
  } catch (err) {
    logger.warn({ err }, 'came_from_order_failed')
  }
  return data
}

export const enrollmentCameFrom: CollectionBeforeChangeHook = async ({ data, operation, req }) => {
  if (operation !== 'create' || !data || hasCameFrom(data)) return data
  try {
    if (typeof data.orderId === 'string' && data.orderId) {
      const found = await req.payload.find({ collection: 'orders', where: { reference: { equals: data.orderId } }, limit: 1, depth: 0, overrideAccess: true })
      const order = found.docs[0] as unknown as Record<string, unknown> | undefined
      if (order && hasCameFrom(order)) mergeCameFrom(data, pickCameFrom(order))
    }
    const studentId = relationId(data.student)
    if (!hasCameFrom(data) && studentId !== null) mergeCameFrom(data, await cameFromForUser(req.payload, studentId))
  } catch (err) {
    logger.warn({ err }, 'came_from_enrollment_failed')
  }
  return data
}
