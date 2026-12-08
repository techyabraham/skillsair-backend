import type { Endpoint, PayloadRequest } from 'payload'
import { z } from 'zod'
import { sendSuccess, asyncHandler, parseBody, readJsonBody } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/authenticate.js'
import { startProgrammeNow } from '../../lib/start-now.js'
import { AppError } from '../../types/index.js'
import { isValidPayloadId } from '../../utils/sanitize.js'

const schema = z.object({ subscriptionId: z.string().min(1) })

/** A learner who chose a later start opens their programme now. Safe to call twice. */
async function handler(req: PayloadRequest): Promise<Response> {
  const user = await requireAuth(req)
  const body = parseBody(schema, await readJsonBody(req))
  if (!isValidPayloadId(body.subscriptionId)) throw new AppError('VALIDATION_ERROR', 'Invalid subscription id')
  const result = await startProgrammeNow(req.payload, { subscriptionId: Number(body.subscriptionId), userId: user.id })
  return sendSuccess(result)
}

export const startNowEndpoint: Endpoint = {
  path: '/subscriptions/start-now',
  method: 'post',
  handler: asyncHandler(handler),
}
