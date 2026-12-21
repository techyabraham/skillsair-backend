import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { Payload } from 'payload'
import { createTestUser, describeWithDb, getTestPayload, truncate } from '../test/payload-harness.js'
import { resetFakeRedis } from '../test/fake-redis.js'
import { fulfillOrder } from './order-fulfillment.js'

vi.mock('./resend.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./resend.js')>()), sendEmail: vi.fn().mockResolvedValue('test-email') }))
vi.mock('./work-queue.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./work-queue.js')>()), enqueue: vi.fn().mockResolvedValue('task') }))

const adContext = { consent: true, fbp: 'fb.1.1734600000000.123456789', ip: '102.89.1.20', userAgent: 'Mozilla/5.0 (Linux; Android 14)', sourceUrl: 'https://skillsair.com/checkout' }

describeWithDb('ad conversions on enrolment (Meta Conversions API)', () => {
  let payload: Payload
  let courseId: number
  let planId: number
  let serial = 0
  const graphCalls = vi.fn()

  const paidOrder = async (userId: number, metadata: Record<string, unknown>) => payload.create({
    collection: 'orders',
    data: { user: userId, type: 'subscription', plan: planId, course: courseId, amount: 2640, currency: 'NGN', status: 'success', reference: `SAS-subscription-${userId}-${++serial}`, paidAt: new Date().toISOString(), metadata: { billing: 'manual', ...metadata } } as never,
    overrideAccess: true,
  })
  const metadataOf = async (id: number | string) => ((await payload.findByID({ collection: 'orders', id, depth: 0, overrideAccess: true })) as unknown as { metadata: Record<string, unknown> }).metadata
  const realFetch = globalThis.fetch

  beforeAll(async () => { payload = await getTestPayload() })
  beforeEach(async () => {
    await truncate(payload, ['enrollments', 'subscriptions', 'orders', 'plans', 'courses', 'users'])
    resetFakeRedis()
    graphCalls.mockReset()
    vi.stubEnv('META_PIXEL_ID', '1234567890')
    vi.stubEnv('META_CAPI_ACCESS_TOKEN', 'test-token')
    // Only Meta's endpoint is faked; anything else goes through as normal.
    vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).startsWith('https://graph.facebook.com/')) {
        graphCalls(String(url), JSON.parse(String(init?.body)))
        return Promise.resolve(new Response('{"events_received":1}', { status: 200 }))
      }
      return realFetch(url, init)
    })
    const course = await payload.create({ collection: 'courses', data: { title: 'Cyber Security', slug: `cyber-${++serial}`, status: 'published', price: 50000 } as never, overrideAccess: true, context: { skipCache: true } })
    courseId = Number(course.id)
    const plan = await payload.create({ collection: 'plans', data: { name: 'Monthly', course: courseId, price: 2500, interval: 'monthly', kind: 'standard', paystackPlanCode: `PLN_${serial}` } as never, overrideAccess: true })
    planId = Number(plan.id)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('marks a first enrolment and sends one Purchase with the order reference as event ID', async () => {
    const user = await createTestUser(payload)
    const order = await paidOrder(Number(user.id), { adContext })
    await fulfillOrder(payload, order.id)
    await fulfillOrder(payload, order.id)
    const metadata = await metadataOf(order.id)
    expect(metadata.adConversion).toBe(true)
    expect(metadata.metaCapi).toMatchObject({ sentAt: expect.any(String) })
    expect(metadata.billing).toBe('manual')
    expect(graphCalls).toHaveBeenCalledTimes(1)
    const [, body] = graphCalls.mock.calls[0] as [string, { data: Array<Record<string, unknown>> }]
    expect(body.data[0]).toMatchObject({ event_name: 'Purchase', event_id: order.reference, custom_data: { value: 2640, currency: 'NGN', content_name: 'Cyber Security' } })
  })

  it('marks the conversion but sends nothing when cookies were declined', async () => {
    const user = await createTestUser(payload)
    const order = await paidOrder(Number(user.id), { adContext: { consent: false } })
    await fulfillOrder(payload, order.id)
    expect((await metadataOf(order.id)).adConversion).toBe(true)
    expect(graphCalls).not.toHaveBeenCalled()
  })

  it('does not count a month-by-month renewal as a conversion', async () => {
    const user = await createTestUser(payload)
    const first = await paidOrder(Number(user.id), { adContext })
    await fulfillOrder(payload, first.id)
    graphCalls.mockReset()
    const renewal = await paidOrder(Number(user.id), { adContext })
    await fulfillOrder(payload, renewal.id)
    expect((await metadataOf(renewal.id)).adConversion).toBeUndefined()
    expect(graphCalls).not.toHaveBeenCalled()
  })
})
