import { resendAdapter } from '@payloadcms/email-resend'
import type { PayloadEmailAdapter, SendEmailOptions } from 'payload'
import { parseMailbox, sendViaCpaas, type CpaasAddress } from './cpaas.js'
import { providerFor } from './email-provider.js'
import { emailRedirectTarget, redirectSubject } from './email-redirect.js'

/**
 * The adapter behind Payload's own emails (admin password reset, user verification). They are
 * transactional, so they follow the same switch as sendEmail: Zoho CPaaS once CPAAS_SEND_MAIL_TOKEN
 * is set, Resend until then or when EMAIL_PROVIDER_TRANSACTIONAL=resend.
 */

type Recipients = SendEmailOptions['to']

/** Nodemailer lets `to` be a string ("A <a@b.c>, d@e.f"), an {name, address} object, or a list of either. */
export function toAddresses(value: Recipients | SendEmailOptions['from']): CpaasAddress[] {
  if (!value) return []
  if (Array.isArray(value)) return value.flatMap((entry) => toAddresses(entry))
  if (typeof value === 'string') {
    return value
      .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map(parseMailbox)
  }
  return value.address ? [{ address: value.address, ...(value.name ? { name: value.name } : {}) }] : []
}

export function transactionalEmailAdapter(options: { defaultFromAddress: string; defaultFromName: string }): PayloadEmailAdapter {
  const resend = resendAdapter({ apiKey: process.env.RESEND_API_KEY ?? '', ...options })
  return (args) => {
    const resendInstance = resend(args)
    return {
      name: 'skillsair-transactional',
      defaultFromAddress: options.defaultFromAddress,
      defaultFromName: options.defaultFromName,
      sendEmail: async (original) => {
        const redirect = emailRedirectTarget()
        const message = redirect
          ? {
              ...original,
              to: redirect,
              cc: undefined,
              bcc: undefined,
              subject: redirectSubject(original.subject ?? '', [...toAddresses(original.to), ...toAddresses(original.cc), ...toAddresses(original.bcc)].map((a) => a.address)),
            }
          : original
        if (providerFor('transactional') !== 'cpaas') return resendInstance.sendEmail(message)
        const to = toAddresses(message.to)
        const from = toAddresses(message.from)[0] ?? { address: options.defaultFromAddress, name: options.defaultFromName }
        const replyTo = toAddresses(message.replyTo)[0]
        const html = typeof message.html === 'string' ? message.html : undefined
        const text = typeof message.text === 'string' ? message.text : undefined
        return sendViaCpaas({
          from,
          to,
          cc: toAddresses(message.cc),
          bcc: toAddresses(message.bcc),
          ...(replyTo ? { replyTo } : {}),
          subject: message.subject ?? '',
          ...(html ? { html } : {}),
          ...(text ? { text } : {}),
        })
      },
    }
  }
}
