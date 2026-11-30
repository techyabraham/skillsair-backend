import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCpaasPayload, cpaasToken, CpaasError, parseMailbox, sendViaCpaas } from './cpaas.js'
import { providerFor } from './email-provider.js'
import { signCpaasPayload, verifyCpaasWebhook } from './cpaas-signature.js'
import { toAddresses } from './payload-email-adapter.js'
import { parseCpaasEvents } from '../endpoints/email/cpaas-webhook.js'

const ENV_KEYS = ['CPAAS_SEND_MAIL_TOKEN', 'CPAAS_API_URL', 'CPAAS_BOUNCE_ADDRESS', 'EMAIL_PROVIDER_TRANSACTIONAL'] as const
let saved: Record<string, string | undefined>

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ENV_KEYS) delete process.env[key]
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  vi.unstubAllGlobals()
})

const base = {
  from: { address: 'imisi@notify.skillsair.com', name: 'Imisi from SkillsAir' },
  to: [{ address: 'ada@example.com' }],
  subject: 'Reset your password',
  html: '<p>Hi</p>',
  text: 'Hi',
}

describe('buildCpaasPayload', () => {
  it('uses the CPAAS field names and switches tracking off by default', () => {
    const payload = buildCpaasPayload({ ...base, replyTo: { address: 'hello@skillsair.com' }, clientReference: 'ref-1' })
    expect(payload).toEqual({
      from: { address: 'imisi@notify.skillsair.com', name: 'Imisi from SkillsAir' },
      to: [{ email_address: { address: 'ada@example.com' } }],
      reply_to: [{ address: 'hello@skillsair.com' }],
      subject: 'Reset your password',
      htmlbody: '<p>Hi</p>',
      textbody: 'Hi',
      client_reference: 'ref-1',
      track_clicks: false,
      track_opens: false,
    })
  })

  it('adds headers, cc/bcc and the bounce address only when given', () => {
    process.env.CPAAS_BOUNCE_ADDRESS = 'bounce@bounce.notify.skillsair.com'
    const payload = buildCpaasPayload({
      ...base,
      cc: [{ address: 'cc@example.com', name: 'Cc' }],
      headers: { 'List-Unsubscribe': '<https://skillsair.com/u>' },
    })
    expect(payload.mime_headers).toEqual({ 'List-Unsubscribe': '<https://skillsair.com/u>' })
    expect(payload.cc).toEqual([{ email_address: { address: 'cc@example.com', name: 'Cc' } }])
    expect(payload.bounce_address).toBe('bounce@bounce.notify.skillsair.com')
    expect(payload).not.toHaveProperty('bcc')
  })

  it('generates a unique client reference when none is given', () => {
    const a = buildCpaasPayload(base).client_reference
    const b = buildCpaasPayload(base).client_reference
    expect(a).toMatch(/^cpaas-/)
    expect(a).not.toBe(b)
  })

  it('rejects a message with no recipient or no body', () => {
    expect(() => buildCpaasPayload({ ...base, to: [] })).toThrow('no recipient')
    expect(() => buildCpaasPayload({ ...base, html: undefined, text: undefined })).toThrow('body')
  })
})

describe('addresses', () => {
  it('parses plain and named mailboxes', () => {
    expect(parseMailbox('a@b.com')).toEqual({ address: 'a@b.com' })
    expect(parseMailbox('Imisi from SkillsAir <imisi@notify.skillsair.com>')).toEqual({ name: 'Imisi from SkillsAir', address: 'imisi@notify.skillsair.com' })
    expect(parseMailbox('"Doe, Jane" <jane@x.com>')).toEqual({ name: 'Doe, Jane', address: 'jane@x.com' })
  })

  it('normalises every shape Payload may pass as `to`', () => {
    expect(toAddresses('a@x.com, "Doe, Jane" <jane@x.com>')).toEqual([{ address: 'a@x.com' }, { name: 'Doe, Jane', address: 'jane@x.com' }])
    expect(toAddresses({ name: 'Ada', address: 'ada@x.com' })).toEqual([{ name: 'Ada', address: 'ada@x.com' }])
    expect(toAddresses(['a@x.com', { name: '', address: 'b@x.com' }])).toEqual([{ address: 'a@x.com' }, { address: 'b@x.com' }])
    expect(toAddresses(undefined)).toEqual([])
  })
})

describe('providerFor', () => {
  it('keeps marketing on Resend even when CPAAS is configured or forced', () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'token'
    expect(providerFor('marketing')).toBe('resend')
    process.env.EMAIL_PROVIDER_TRANSACTIONAL = 'cpaas'
    expect(providerFor('marketing')).toBe('resend')
  })

  it('sends transactional through CPAAS once the token is set, and through Resend before', () => {
    expect(providerFor('transactional')).toBe('resend')
    process.env.CPAAS_SEND_MAIL_TOKEN = 'token'
    expect(providerFor('transactional')).toBe('cpaas')
  })

  it('lets EMAIL_PROVIDER_TRANSACTIONAL roll back to Resend', () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'token'
    process.env.EMAIL_PROVIDER_TRANSACTIONAL = 'resend'
    expect(providerFor('transactional')).toBe('resend')
  })

  it('accepts the token with or without the Zoho prefix', () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'Zoho-enczapikey abc123'
    expect(cpaasToken()).toBe('abc123')
    process.env.CPAAS_SEND_MAIL_TOKEN = '  abc123 '
    expect(cpaasToken()).toBe('abc123')
  })
})

describe('sendViaCpaas', () => {
  it('posts to the API with the token and returns the client reference', async () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'secret-token'
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ code: 'EM_104', message: 'OK' }], message: 'OK', request_id: 'req-9' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await sendViaCpaas({ ...base, clientReference: 'ref-7' })
    expect(result).toEqual({ requestId: 'req-9', clientReference: 'ref-7' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://cpaas.zoho.com/v1.1/email')
    expect((init.headers as Record<string, string>).Authorization).toBe('Zoho-enczapikey secret-token')
    expect(JSON.parse(init.body as string).client_reference).toBe('ref-7')
  })

  it('honours CPAAS_API_URL for other data centres', async () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'secret-token'
    process.env.CPAAS_API_URL = 'https://cpaas.zoho.eu/v1.1/email'
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ request_id: 'r' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await sendViaCpaas(base)
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://cpaas.zoho.eu/v1.1/email')
  })

  it('throws a CpaasError that names the failure but never the token', async () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'secret-token'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: { error_code: 'TM_3004', message: 'Invalid request secret-token' }, message: 'error' }), { status: 400 })))
    const error = await sendViaCpaas(base).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(CpaasError)
    expect((error as CpaasError).status).toBe(400)
    expect((error as CpaasError).message).toContain('TM_3004')
    expect((error as CpaasError).message).not.toContain('secret-token')
  })

  it('fails clearly when the token is missing', async () => {
    await expect(sendViaCpaas(base)).rejects.toThrow('CPAAS_SEND_MAIL_TOKEN is not configured')
  })
})

describe('webhook signature', () => {
  const secret = 'agent-authentication-key'
  const event = JSON.stringify({ event_name: ['hardbounce'], event_message: [] })
  const header = (data: string, ts: number, key = secret) => `ts=${ts};s=${encodeURIComponent(signCpaasPayload(data, key))};s-algorithm=HmacSHA256`
  const now = 1_800_000_000_000

  it('accepts a form-encoded body, the way Zoho posts it', () => {
    const body = `data=${encodeURIComponent(event)}`
    expect(verifyCpaasWebhook(body, header(event, now - 1000), secret, now)).toBe(event)
  })

  it('accepts a plain JSON body', () => {
    expect(verifyCpaasWebhook(event, header(event, now - 1000), secret, now)).toBe(event)
  })

  it('rejects a tampered body, a wrong key, a missing key and a bad header', () => {
    const body = `data=${encodeURIComponent(event)}`
    const tampered = `data=${encodeURIComponent(event.replace('hardbounce', 'email_open'))}`
    expect(verifyCpaasWebhook(tampered, header(event, now), secret, now)).toBeNull()
    expect(verifyCpaasWebhook(body, header(event, now, 'other-key'), secret, now)).toBeNull()
    expect(verifyCpaasWebhook(body, header(event, now), undefined, now)).toBeNull()
    expect(verifyCpaasWebhook(body, null, secret, now)).toBeNull()
    expect(verifyCpaasWebhook(body, 'garbage', secret, now)).toBeNull()
  })

  it('rejects a stale or future timestamp', () => {
    const body = `data=${encodeURIComponent(event)}`
    expect(verifyCpaasWebhook(body, header(event, now - 11 * 60 * 1000), secret, now)).toBeNull()
    expect(verifyCpaasWebhook(body, header(event, now + 11 * 60 * 1000), secret, now)).toBeNull()
    expect(verifyCpaasWebhook(body, header(event, now - 5 * 60 * 1000), secret, now)).toBe(event)
  })
})

describe('parseCpaasEvents', () => {
  const info = { client_reference: 'cpaas-abc', to: [{ email_address: { address: 'Ada@Example.com' } }] }

  it('turns a hard bounce into a suppression for the recipient', () => {
    const [event] = parseCpaasEvents({ event_name: ['hardbounce'], event_message: [{ email_info: info, event_data: { details: [{ time: '2026-11-26T10:00:00Z' }] } }] })
    expect(event).toMatchObject({ kind: 'hard_bounce', providerId: 'cpaas-abc', emails: ['ada@example.com'], at: '2026-11-26T10:00:00.000Z' })
    const [named] = parseCpaasEvents({
      event_name: ['hardbounce'],
      event_message: [{
        email_info: { ...info, to: [...info.to, { email_address: { address: 'another@example.com' } }] },
        event_data: { details: [{ bounced_recipient: 'BOUNCED@example.com' }] },
      }],
    })
    expect(named?.emails).toEqual(['bounced@example.com'])
  })

  it('ignores soft bounces and unknown events', () => {
    expect(parseCpaasEvents({ event_name: ['softbounce'], event_message: [{ email_info: info }] })[0]?.kind).toBe('soft_bounce')
    expect(parseCpaasEvents({ event_name: ['something_new'], event_message: [{ email_info: info }] })[0]?.kind).toBe('other')
  })

  it('recognises opens, clicks and feedback-loop complaints', () => {
    expect(parseCpaasEvents({ event_name: ['email_open'], event_message: [{ email_info: info }] })[0]?.kind).toBe('open')
    expect(parseCpaasEvents({ event_name: ['email_link_click'], event_message: [{ email_info: info }] })[0]?.kind).toBe('click')
    expect(parseCpaasEvents({ event_name: ['feedback_loop'], event_message: [{ email_info: info }] })[0]?.kind).toBe('complaint')
    expect(parseCpaasEvents({ event_name: ['x'], event_message: [{ email_info: { ...info, object: 'fbl_complaint' } }] })[0]?.kind).toBe('complaint')
  })

  it('handles a bare string event name and a missing message list', () => {
    expect(parseCpaasEvents({ event_name: 'hardbounce', event_message: [{ email_info: info }] })[0]?.kind).toBe('hard_bounce')
    expect(parseCpaasEvents({ event_name: ['hardbounce'] })).toEqual([])
  })
})
