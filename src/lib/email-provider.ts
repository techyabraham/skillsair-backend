import { isCpaasConfigured } from './cpaas.js'

/**
 * Two sending streams on separate subdomains, so a marketing complaint can never block a
 * receipt: transactional (receipts, account, the offer someone asked for) and marketing
 * (sales sequences, nudges, reminders).
 */
export type EmailStream = 'transactional' | 'marketing'
export type EmailProvider = 'cpaas' | 'resend'

/**
 * Transactional email goes through Zoho CPaaS once CPAAS_SEND_MAIL_TOKEN is set, and through
 * Resend until then. EMAIL_PROVIDER_TRANSACTIONAL=resend|cpaas forces one (use `resend` as an
 * instant rollback).
 *
 * Marketing always stays on Resend: Zoho CPaaS is transactional-only and does not allow
 * promotional or bulk email, so this is deliberately not configurable.
 */
export function providerFor(stream: EmailStream): EmailProvider {
  if (stream === 'marketing') return 'resend'
  const forced = process.env.EMAIL_PROVIDER_TRANSACTIONAL?.trim().toLowerCase()
  if (forced === 'resend' || forced === 'cpaas') return forced
  return isCpaasConfigured() ? 'cpaas' : 'resend'
}
