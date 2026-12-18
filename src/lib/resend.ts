import { Resend } from 'resend'
import { logger } from './logger.js'
import { sendViaCpaas } from './cpaas.js'
import { providerFor, type EmailStream } from './email-provider.js'
import { emailRedirectTarget, redirectSubject } from './email-redirect.js'
import { emailVerification, passwordReset, supportCode } from '../emails/index.js'
import { accountAccessExtended } from '../emails/account-access-extended.js'
import { accountAdminEnrolment, type AccountAdminEnrolmentData } from '../emails/account-admin-enrolment.js'
import { accountEnrolment } from '../emails/account-enrolment.js'
import { accountWelcome } from '../emails/account-welcome.js'
import { leadDailySummary, type LeadSummaryInput } from '../emails/account-lead-summary.js'
import { getSettings } from '../emails/override-store.js'

export type { LeadSummaryInput }

let resendClient: Resend | null = null

function getClient(): Resend {
  if (!resendClient) {
    const apiKey = process.env.RESEND_API_KEY
    if (!apiKey) throw new Error('RESEND_API_KEY is not configured')
    resendClient = new Resend(apiKey)
  }
  return resendClient
}

export interface EmailContent {
  subject: string
  html: string
  text: string
}

/**
 * Two sending streams on separate subdomains (see email-provider.ts). Transactional goes through
 * Zoho CPaaS (formerly ZeptoMail) when CPAAS_SEND_MAIL_TOKEN is set; marketing always goes through
 * Resend. Both use one sender name, and replies go to a monitored inbox that Imisi reads.
 *
 * This file keeps its old name so the many importers don't change; it is now the provider-neutral
 * entry point (sendEmail) plus the account email templates.
 */
export type { EmailStream }

export interface SendEmailOptions {
  stream?: EmailStream
  /** Extra headers, e.g. List-Unsubscribe for marketing and service email. */
  headers?: Record<string, string>
  /** Resend tags, e.g. { track: 'A', step: 'A1' }; letters, numbers, _ and - only. Not sent via CPAAS, which has no tags. */
  tags?: Record<string, string>
}

export const EMAIL_SENDER_NAME = process.env.EMAIL_FROM_NAME ?? 'Imisi from SkillsAir'
const FROM_TRANSACTIONAL = process.env.EMAIL_FROM_TRANSACTIONAL ?? process.env.EMAIL_FROM ?? 'imisi@notify.skillsair.com'
const FROM_MARKETING = process.env.EMAIL_FROM_MARKETING ?? 'imisi@mail.skillsair.com'
const REPLY_TO = process.env.EMAIL_REPLY_TO ?? 'hello@skillsair.com'

export function senderParts(stream: EmailStream): { name: string; address: string } {
  // Studio (Email settings) can change the display name; the addresses stay as configured.
  return { name: getSettings().senderName || EMAIL_SENDER_NAME, address: stream === 'marketing' ? FROM_MARKETING : FROM_TRANSACTIONAL }
}

export function senderAddress(stream: EmailStream): string {
  const { name, address } = senderParts(stream)
  return `${name} <${address}>`
}

async function sendWithResend(to: string, content: EmailContent, stream: EmailStream, options: SendEmailOptions): Promise<string | null> {
  const result = await getClient().emails.send({
    from: senderAddress(stream),
    to,
    replyTo: REPLY_TO,
    subject: content.subject,
    html: content.html,
    text: content.text,
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.tags ? { tags: Object.entries(options.tags).map(([name, value]) => ({ name, value: value.replace(/[^A-Za-z0-9_-]/g, '_') })) } : {}),
  })
  if (result.error) throw new Error(`${result.error.name}: ${result.error.message}`)
  return result.data?.id ?? null
}

async function sendWithCpaas(to: string, content: EmailContent, stream: EmailStream, options: SendEmailOptions): Promise<string | null> {
  const result = await sendViaCpaas({
    from: senderParts(stream),
    to: [{ address: to.trim() }],
    replyTo: { address: REPLY_TO },
    subject: content.subject,
    html: content.html,
    text: content.text,
    ...(options.headers ? { headers: options.headers } : {}),
  })
  logger.debug({ requestId: result.requestId, stream }, 'email_sent_cpaas')
  return result.clientReference
}

/**
 * Sends one email and returns the id stored as the message's providerId: Resend's email id, or
 * the CPAAS client reference. Webhook events carry the same id back (used to match bounce and click events).
 */
export async function sendEmail(to: string, content: EmailContent, options: SendEmailOptions = {}): Promise<string | null> {
  const stream = options.stream ?? 'transactional'
  const provider = providerFor(stream)
  const redirect = emailRedirectTarget()
  if (redirect) {
    content = { ...content, subject: redirectSubject(content.subject, [to]) }
    to = redirect
  }
  try {
    return provider === 'cpaas' ? await sendWithCpaas(to, content, stream, options) : await sendWithResend(to, content, stream, options)
  } catch (err) {
    logger.error({ err, stream, provider, subject: content.subject }, 'email_send_failed')
    throw err
  }
}

/** The account emails are Studio-editable templates in src/emails/account-*.ts; these keep their callers unchanged. */
const content = (rendered: { subject: string; html: string; text: string }): EmailContent => ({ subject: rendered.subject, html: rendered.html, text: rendered.text })

export function welcomeEmail(firstName: string): EmailContent {
  return content(accountWelcome.render({ firstName }))
}

export function emailVerificationEmail(firstName: string, verifyUrl: string): EmailContent {
  return emailVerification.render({ firstName, verifyUrl })
}

export function passwordResetEmail(firstName: string, resetUrl: string): EmailContent {
  return passwordReset.render({ firstName, resetUrl })
}

/** The 6-digit code a support chat visitor types to prove they own this address. */
export function supportCodeEmail(firstName: string, code: string): EmailContent {
  return supportCode.render({ firstName, code })
}

export function enrollmentConfirmationEmail(firstName: string, courseName: string, courseUrl: string): EmailContent {
  return content(accountEnrolment.render({ firstName, courseName, courseUrl }))
}

export function accessExtendedEmail(firstName: string, newExpiryDate: string, daysAdded: number, reason: string): EmailContent {
  return content(accountAccessExtended.render({ firstName, newExpiryDate, daysAdded, reason }))
}

export function adminEnrolmentEmail(data: AccountAdminEnrolmentData): EmailContent {
  return content(accountAdminEnrolment.render(data))
}

/** Internal daily summary for the team. Contains first names only, no contact details. */
export function leadDailySummaryEmail(input: LeadSummaryInput): EmailContent {
  return content(leadDailySummary.render(input))
}
