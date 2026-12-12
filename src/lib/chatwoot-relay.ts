import { logger } from './logger.js'

/**
 * WhatsApp → Chatwoot relay. Meta sends one number's webhooks to one address, and that address
 * stays this backend's /api/whatsapp/webhook, so opt-outs, lead logging and scoring keep working.
 * When CHATWOOT_WHATSAPP_RELAY_URL is set, every signed delivery is passed on unchanged (same raw
 * body, same X-Hub-Signature-256) to the Chatwoot WhatsApp inbox, where the AI agent and the team
 * reply. The backend then sends no free-text replies of its own, so nobody gets two answers.
 * Templates (offer ready, payment help...) are still sent from here.
 */

const TIMEOUT_MS = 8_000

export function chatwootRelayUrl(): string | null {
  const url = (process.env.CHATWOOT_WHATSAPP_RELAY_URL ?? '').trim()
  return url.startsWith('https://') || url.startsWith('http://') ? url : null
}

export function chatwootRelayEnabled(): boolean {
  return chatwootRelayUrl() !== null
}

async function postOnce(url: string, rawBody: string, signature: string | null): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(signature ? { 'X-Hub-Signature-256': signature } : {}) },
      body: rawBody,
      signal: controller.signal,
    })
    if (response.ok) return true
    logger.error({ status: response.status }, 'chatwoot_relay_rejected')
    return response.status < 500
  } catch (err) {
    logger.error({ err }, 'chatwoot_relay_failed')
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** Passes one Meta delivery on to Chatwoot. Never throws; retries once on a network or 5xx error. */
export async function relayToChatwoot(rawBody: string, signature: string | null): Promise<void> {
  const url = chatwootRelayUrl()
  if (!url) return
  if (await postOnce(url, rawBody, signature)) return
  await postOnce(url, rawBody, signature)
}
