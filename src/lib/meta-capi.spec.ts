import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildPurchaseEvent, cleanAdContext, sendPurchaseToMeta, type PurchaseInput } from './meta-capi.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const NOW = Date.parse('2026-12-19T12:00:00Z')

const base: PurchaseInput = {
  reference: 'SAS-subscription-9-1790000000000',
  paidAt: '2026-12-19T11:58:00Z',
  amount: 2640,
  currency: 'NGN',
  email: '  Kunle@Example.com ',
  userId: 9,
  course: { id: 12, slug: 'cyber-security', title: 'Cyber Security' },
  adContext: {
    consent: true,
    fbp: 'fb.1.1734600000000.123456789',
    fbc: 'fb.1.1734600000000.IwAR0abc',
    ip: '102.89.1.20',
    userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    sourceUrl: 'https://skillsair.com/checkout?course=cyber-security',
  },
}

describe('cleanAdContext', () => {
  it('keeps valid fields and drops bad ones', () => {
    expect(cleanAdContext({ consent: true, fbp: 'not-a-cookie', ip: '999.1.1.1', userAgent: 'UA', sourceUrl: 'https://skillsair.com/checkout' }))
      .toEqual({ consent: true, userAgent: 'UA', sourceUrl: 'https://skillsair.com/checkout' })
  })

  it('stores nothing but the choice when cookies were declined', () => {
    expect(cleanAdContext({ consent: false, fbp: 'fb.1.1.2', ip: '102.89.1.20', userAgent: 'UA' })).toEqual({ consent: false })
  })

  it('ignores a missing or malformed context', () => {
    expect(cleanAdContext(undefined)).toBeUndefined()
    expect(cleanAdContext({ consent: 'yes' })).toBeUndefined()
  })
})

describe('buildPurchaseEvent', () => {
  it('uses the order reference as the event ID and hashes the email and user ID', () => {
    const event = buildPurchaseEvent(base, NOW)
    expect(event).toMatchObject({
      event_name: 'Purchase',
      event_id: base.reference,
      event_time: Math.floor(Date.parse('2026-12-19T11:58:00Z') / 1000),
      action_source: 'website',
      event_source_url: base.adContext?.sourceUrl,
      user_data: {
        em: [hash('kunle@example.com')],
        external_id: [hash('9')],
        client_ip_address: '102.89.1.20',
        client_user_agent: 'Mozilla/5.0 (Linux; Android 14)',
        fbp: 'fb.1.1734600000000.123456789',
        fbc: 'fb.1.1734600000000.IwAR0abc',
      },
      custom_data: { currency: 'NGN', value: 2640, order_id: base.reference, content_ids: ['cyber-security'], content_type: 'product', content_name: 'Cyber Security' },
    })
    expect(JSON.stringify(event)).not.toContain('kunle@example.com')
  })

  it('sends nothing without cookie consent', () => {
    expect(buildPurchaseEvent({ ...base, adContext: { consent: false } }, NOW)).toBeNull()
    expect(buildPurchaseEvent({ ...base, adContext: undefined }, NOW)).toBeNull()
  })

  it('skips payments older than Meta accepts (7 days)', () => {
    expect(buildPurchaseEvent({ ...base, paidAt: '2026-12-01T00:00:00Z' }, NOW)).toBeNull()
  })
})

describe('sendPurchaseToMeta', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('META_PIXEL_ID', '1234567890')
    vi.stubEnv('META_CAPI_ACCESS_TOKEN', 'test-token')
    vi.stubEnv('META_CAPI_TEST_EVENT_CODE', 'TEST123')
    vi.stubEnv('META_GRAPH_VERSION', '')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('posts one event to the pixel with the token in the header', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ events_received: 1 }), { status: 200 }))
    expect(await sendPurchaseToMeta({ ...base, paidAt: new Date().toISOString() })).toEqual({ sent: true })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://graph.facebook.com/v25.0/1234567890/events')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token')
    const body = JSON.parse(String(init.body)) as { data: Array<{ event_id: string }>; test_event_code?: string }
    expect(body.data).toHaveLength(1)
    expect(body.data[0]?.event_id).toBe(base.reference)
    expect(body.test_event_code).toBe('TEST123')
    expect(String(init.body)).not.toContain('test-token')
  })

  it('does nothing until the pixel and token are set', async () => {
    vi.stubEnv('META_CAPI_ACCESS_TOKEN', '')
    expect(await sendPurchaseToMeta(base)).toEqual({ sent: false, reason: 'not_configured' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a refusal without throwing', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { message: 'Invalid token', code: 190 } }), { status: 400 }))
    expect(await sendPurchaseToMeta({ ...base, paidAt: new Date().toISOString() })).toEqual({ sent: false, reason: 'http_400' })
  })

  it('retries once when Meta is unreachable', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce(new Response('{}', { status: 200 }))
    expect(await sendPurchaseToMeta({ ...base, paidAt: new Date().toISOString() })).toEqual({ sent: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
