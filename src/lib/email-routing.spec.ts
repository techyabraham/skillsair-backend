import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const resendSend = vi.hoisted(() => vi.fn(async () => ({ data: { id: 'resend-id-1' }, error: null })))
vi.mock('resend', () => ({ Resend: class { emails = { send: resendSend } } }))

import { sendEmail } from './resend.js'

const content = { subject: 'Hello', html: '<p>Hello</p>', text: 'Hello' }
const ENV_KEYS = ['CPAAS_SEND_MAIL_TOKEN', 'EMAIL_PROVIDER_TRANSACTIONAL', 'RESEND_API_KEY'] as const
let saved: Record<string, string | undefined>
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  process.env.RESEND_API_KEY = 're_test'
  delete process.env.CPAAS_SEND_MAIL_TOKEN
  delete process.env.EMAIL_PROVIDER_TRANSACTIONAL
  resendSend.mockClear()
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ request_id: 'req-1' }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  vi.unstubAllGlobals()
})

describe('sendEmail routing', () => {
  it('uses Resend for everything until CPAAS is configured', async () => {
    expect(await sendEmail('ada@example.com', content)).toBe('resend-id-1')
    expect(resendSend).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends transactional email through CPAAS once the token is set', async () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'token'
    const providerId = await sendEmail('ada@example.com', content)
    expect(resendSend).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]).body as string)
    expect(body.to).toEqual([{ email_address: { address: 'ada@example.com' } }])
    expect(body.from.address).toMatch(/@/)
    expect(body.reply_to).toEqual([{ address: 'hello@skillsair.com' }])
    expect(providerId).toBe(body.client_reference)
  })

  it('keeps marketing on Resend, with its tags and headers, even with CPAAS configured', async () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'token'
    const id = await sendEmail('ada@example.com', content, { stream: 'marketing', headers: { 'List-Unsubscribe': '<https://x>' }, tags: { track: 'A', step: 'A1' } })
    expect(id).toBe('resend-id-1')
    expect(fetchMock).not.toHaveBeenCalled()
    const call = (resendSend.mock.calls[0] as unknown as [Record<string, unknown>])[0]
    expect(call.headers).toEqual({ 'List-Unsubscribe': '<https://x>' })
    expect(call.tags).toEqual([{ name: 'track', value: 'A' }, { name: 'step', value: 'A1' }])
  })

  it('rolls transactional back to Resend with EMAIL_PROVIDER_TRANSACTIONAL=resend', async () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'token'
    process.env.EMAIL_PROVIDER_TRANSACTIONAL = 'resend'
    await sendEmail('ada@example.com', content)
    expect(resendSend).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('surfaces a CPAAS failure to the caller so existing error handling still applies', async () => {
    process.env.CPAAS_SEND_MAIL_TOKEN = 'token'
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { error_code: 'TM_3201', message: 'Sender domain not verified' } }), { status: 400 }))
    await expect(sendEmail('ada@example.com', content)).rejects.toThrow('Sender domain not verified')
  })
})
