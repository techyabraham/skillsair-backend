import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const resendSend = vi.hoisted(() => vi.fn(async () => ({ data: { id: 'resend-id-1' }, error: null })))
vi.mock('resend', () => ({ Resend: class { emails = { send: resendSend } } }))

import { sendEmail } from './resend.js'

const content = { subject: 'Hello', html: '<p>Hello</p>', text: 'Hello' }
const ENV_KEYS = ['CPAAS_SEND_MAIL_TOKEN', 'EMAIL_PROVIDER_TRANSACTIONAL', 'RESEND_API_KEY', 'EMAIL_REDIRECT_TO'] as const
let saved: Record<string, string | undefined>
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  process.env.RESEND_API_KEY = 're_test'
  delete process.env.CPAAS_SEND_MAIL_TOKEN
  delete process.env.EMAIL_PROVIDER_TRANSACTIONAL
  delete process.env.EMAIL_REDIRECT_TO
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

describe('EMAIL_REDIRECT_TO (staging)', () => {
  it('sends to the real recipient when unset', async () => {
    await sendEmail('learner@example.com', content, { stream: 'marketing' })
    expect(resendSend).toHaveBeenCalledWith(expect.objectContaining({ to: 'learner@example.com', subject: 'Hello' }))
  })

  it('redirects Resend email and keeps the intended recipient in the subject', async () => {
    process.env.EMAIL_REDIRECT_TO = 'tester@example.test'
    await sendEmail('learner@example.com', content, { stream: 'marketing' })
    expect(resendSend).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'tester@example.test', subject: '[STAGING → learner@example.com] Hello' }),
    )
  })

  it('redirects CPAAS email too', async () => {
    process.env.EMAIL_REDIRECT_TO = 'tester@example.test'
    process.env.CPAAS_SEND_MAIL_TOKEN = 'token'
    await sendEmail('learner@example.com', content)
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))
    expect(JSON.stringify(body.to)).toContain('tester@example.test')
    expect(JSON.stringify(body.to)).not.toContain('learner@example.com')
    expect(body.subject).toBe('[STAGING → learner@example.com] Hello')
  })
})
