import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatwootRelayEnabled, relayToChatwoot } from './chatwoot-relay.js'

describe('Chatwoot WhatsApp relay', () => {
  afterEach(() => {
    delete process.env.CHATWOOT_WHATSAPP_RELAY_URL
    vi.unstubAllGlobals()
  })

  it('is off without a URL and sends nothing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(chatwootRelayEnabled()).toBe(false)
    await relayToChatwoot('{}', 'sha256=abc')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('passes the raw body and Meta signature on unchanged', async () => {
    process.env.CHATWOOT_WHATSAPP_RELAY_URL = 'https://support.example.com/webhooks/whatsapp/+2347042369143'
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await relayToChatwoot('{"entry":[]}', 'sha256=abc')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(process.env.CHATWOOT_WHATSAPP_RELAY_URL)
    expect(init.body).toBe('{"entry":[]}')
    expect((init.headers as Record<string, string>)['X-Hub-Signature-256']).toBe('sha256=abc')
  })

  it('retries once on a server error and never throws', async () => {
    process.env.CHATWOOT_WHATSAPP_RELAY_URL = 'https://support.example.com/webhooks/whatsapp/x'
    const fetchMock = vi.fn().mockResolvedValue(new Response('down', { status: 502 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(relayToChatwoot('{}', null)).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not retry a rejected (4xx) delivery', async () => {
    process.env.CHATWOOT_WHATSAPP_RELAY_URL = 'https://support.example.com/webhooks/whatsapp/x'
    const fetchMock = vi.fn().mockResolvedValue(new Response('no', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    await relayToChatwoot('{}', null)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
