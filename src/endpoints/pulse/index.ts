import type { Endpoint, PayloadRequest } from 'payload'
import { z } from 'zod'
import { asyncHandler, parseBody, readJsonBody, sendSuccess } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/authenticate.js'
import { AppError, type AuthUser } from '../../types/index.js'
import { getSources, SOURCE_KINDS, SOURCE_PERIODS, type SourceKind, type SourcePeriod } from '../../lib/pulse-sources.js'
import { getPulseDay, getPulseHealth, getPulseSummary, pgCode, removeDevice, saveDevice, sendPulsePush, vapidPublicKey } from '../../lib/pulse.js'

/**
 * Pulse, the owner's live numbers app (/pulse). Admin accounts only; signed in with the normal
 * /api/auth/login, sent as a Bearer token. See docs/PULSE.md.
 */

async function requireOwner(req: PayloadRequest): Promise<AuthUser> {
  const user = await requireAuth(req)
  if (user.role !== 'admin') throw new AppError('INSUFFICIENT_PERMISSION', 'Pulse is for SkillsAir admins only')
  return user
}

function noStore(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store')
  return response
}

/** GET /api/pulse/summary: the three numbers (today, month, all time, 14 days) and the latest events. */
async function summaryHandler(req: PayloadRequest): Promise<Response> {
  await requireOwner(req)
  try {
    return noStore(sendSuccess({ ...(await getPulseSummary(req.payload)), push: { publicKey: vapidPublicKey() } }))
  } catch (err) {
    if (pgCode(err) === '42P01' || pgCode(err) === '42703') {
      throw new AppError('FEATURE_DISABLED', 'Pulse’s database update hasn’t run yet. In Coolify, redeploy the migration runner, then run npm run migrate in its Terminal.')
    }
    throw err
  }
}

/** GET /api/pulse/day?date=YYYY-MM-DD: the numbers, funnel and events for one Lagos day (Yesterday or a picked date). */
async function dayHandler(req: PayloadRequest): Promise<Response> {
  await requireOwner(req)
  const date = new URL(req.url ?? '', 'http://localhost').searchParams.get('date') ?? ''
  try {
    const day = await getPulseDay(req.payload, date)
    if (!day) throw new AppError('VALIDATION_ERROR', 'Pick a date between 1 January 2020 and today.')
    return noStore(sendSuccess(day))
  } catch (err) {
    if (pgCode(err) === '42P01' || pgCode(err) === '42703') {
      throw new AppError('FEATURE_DISABLED', 'Pulse’s database update hasn’t run yet. In Coolify, redeploy the migration runner, then run npm run migrate in its Terminal.')
    }
    throw err
  }
}

/**
 * GET /api/pulse/sources?period=today|7d|month|30d|all&kind=all|applicant|account|enrolment:
 * where every applicant, account and enrolment came from (docs/SOURCES.md).
 */
async function sourcesHandler(req: PayloadRequest): Promise<Response> {
  await requireOwner(req)
  const url = new URL(req.url ?? '', 'http://localhost')
  const periodParam = url.searchParams.get('period') ?? 'month'
  const kindParam = url.searchParams.get('kind') ?? 'all'
  const period = (SOURCE_PERIODS as readonly string[]).includes(periodParam) ? (periodParam as SourcePeriod) : 'month'
  const kind = (SOURCE_KINDS as readonly string[]).includes(kindParam) ? (kindParam as SourceKind) : 'all'
  try {
    return noStore(sendSuccess(await getSources(req.payload, { period, kind })))
  } catch (err) {
    if (pgCode(err) === '42P01' || pgCode(err) === '42703') {
      throw new AppError('FEATURE_DISABLED', 'The “where they came from” database update hasn’t run yet. In Coolify, redeploy the migration runner, then run npm run migrate in its Terminal.')
    }
    throw err
  }
}

const subscribeSchema = z.object({
  endpoint: z.string().url().max(2000),
  keys: z.object({ p256dh: z.string().min(1).max(500), auth: z.string().min(1).max(200) }),
  label: z.string().trim().max(100).optional(),
})

/** POST /api/pulse/push/subscribe: this browser receives a notification for every enrolment. */
async function subscribeHandler(req: PayloadRequest): Promise<Response> {
  const user = await requireOwner(req)
  const body = parseBody(subscribeSchema, await readJsonBody(req))
  if (!body.endpoint.startsWith('https://')) throw new AppError('VALIDATION_ERROR', 'Push endpoint must use HTTPS')
  await saveDevice(req.payload, user.id, body)
  return noStore(sendSuccess({ subscribed: true }))
}

/** POST /api/pulse/push/unsubscribe: stop notifications on this browser. */
async function unsubscribeHandler(req: PayloadRequest): Promise<Response> {
  const user = await requireOwner(req)
  const body = parseBody(z.object({ endpoint: z.string().url().max(2000) }), await readJsonBody(req))
  await removeDevice(req.payload, user.id, body.endpoint)
  return noStore(sendSuccess({ subscribed: false }))
}

/** POST /api/pulse/push/test: a sample enrolment notification to the caller's own devices. */
async function testHandler(req: PayloadRequest): Promise<Response> {
  const user = await requireOwner(req)
  const result = await sendPulsePush(req.payload, { key: `test-${Date.now()}`, kind: 'enrolment', amount: 3148, courseTitle: 'Data Analysis', firstName: 'Test' }, user.id)
  if (!result.configured) throw new AppError('FEATURE_DISABLED', 'Push is not set up on the server yet (PULSE_VAPID_* keys)')
  return noStore(sendSuccess(result))
}

/** POST /api/pulse/health { endpoint? }: why alerts would or wouldn't reach this phone. */
async function healthHandler(req: PayloadRequest): Promise<Response> {
  const user = await requireOwner(req)
  const body = parseBody(z.object({ endpoint: z.string().url().max(2000).optional() }), await readJsonBody(req).catch(() => ({})))
  return noStore(sendSuccess(await getPulseHealth(req.payload, user.id, body.endpoint ?? null)))
}

export const pulseEndpoints: Endpoint[] = [
  { path: '/pulse/health', method: 'post', handler: asyncHandler(healthHandler) },
  { path: '/pulse/summary', method: 'get', handler: asyncHandler(summaryHandler) },
  { path: '/pulse/day', method: 'get', handler: asyncHandler(dayHandler) },
  { path: '/pulse/sources', method: 'get', handler: asyncHandler(sourcesHandler) },
  { path: '/pulse/push/subscribe', method: 'post', handler: asyncHandler(subscribeHandler) },
  { path: '/pulse/push/unsubscribe', method: 'post', handler: asyncHandler(unsubscribeHandler) },
  { path: '/pulse/push/test', method: 'post', handler: asyncHandler(testHandler) },
]
