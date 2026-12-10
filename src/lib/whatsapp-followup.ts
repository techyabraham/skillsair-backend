/**
 * Follow-up WhatsApp messages that Studio fills in when the WhatsApp button on an applicant's page
 * is clicked (wa.me link with the text already typed; the admin presses send in WhatsApp).
 *
 * The wording is edited in Studio → Messaging → WhatsApp messages (global `whatsapp-messages`).
 * Each applicant stage has its own message. An empty field uses the standard message below; a
 * stage with no standard message opens a blank chat, as before.
 *
 * Placeholders: {name}, {programme}, {link}, {deadline}.
 * - {name} falls back to "there", {programme} to "a SkillsAir programme", and {link} to the apply page.
 * - {deadline} is the scholarship window's closing day, only while the window is open and the
 *   date is still ahead. Otherwise, every line that mentions {deadline} is left out, so a
 *   message never shows a date that has passed.
 */

export const FOLLOW_UP_STAGES = ['newApplicant', 'offerViewed', 'accountCreated', 'paid'] as const
export type FollowUpStage = (typeof FOLLOW_UP_STAGES)[number]

/** Lead status → which message it gets. `lost` gets none (blank chat). */
export function stageForStatus(status: unknown): FollowUpStage | null {
  switch (status) {
    case 'new':
    case 'contacted':
      return 'newApplicant'
    case 'offer_viewed':
      return 'offerViewed'
    case 'account_created':
      return 'accountCreated'
    case 'paid':
      return 'paid'
    default:
      return null
  }
}

export const STAGE_LABELS: Record<FollowUpStage, string> = {
  newApplicant: 'Applied, offer not opened yet',
  offerViewed: 'Offer viewed, no account yet',
  accountCreated: 'Account created, not paid',
  paid: 'Paid',
}

const BENEFITS = `Here's what you get:
• A guided 12-week plan, about 8 hours a week, on your phone or laptop
• A certificate employers can verify online
• Access to internship openings with our partner companies once you're certified
• Free access to our Freelancer's Academy, so you can learn to win clients and get paid, including by clients abroad`

/** Standard messages, used when the Studio field is empty. */
export const DEFAULT_FOLLOW_UPS: Partial<Record<FollowUpStage, string>> = {
  offerViewed: `Hi {name}, this is Abraham from SkillsAir 👋

I saw you opened your scholarship offer for *{programme}*. Is there anything you'd like to know before you start? Reply here and I'll answer you personally.

${BENEFITS}

The scholarship is open until *{deadline}*.
You can pick up right where you stopped here: {link}`,
  accountCreated: `Hi {name}, this is Abraham from SkillsAir 👋

I saw you started enrolling for *{programme}* but didn't finish. Did something get in the way, like a payment issue or a question about the programme? Reply here and I'll sort it out for you personally.

${BENEFITS}

The scholarship is open until *{deadline}*.
You can finish your enrolment here: {link}`,
}

export type FollowUpValues = {
  name?: string | null
  programme?: string | null
  link?: string | null
  deadline?: string | null
}

/** Fills the placeholders. Lines that mention {deadline} are dropped when there is no deadline. */
export function renderFollowUp(template: string, values: FollowUpValues): string {
  const filled: Record<string, string> = {
    name: values.name?.trim() || 'there',
    programme: values.programme?.trim() || 'a SkillsAir programme',
    link: values.link?.trim() || 'skillsair.com/apply',
    deadline: values.deadline?.trim() || '',
  }
  const lines = template
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => filled.deadline || !/\{deadline\}/i.test(line))
    .map((line) => line.replace(/\{(name|programme|link|deadline)\}/gi, (_, key: string) => filled[key.toLowerCase()] ?? ''))
  // Dropping a line can leave two blank lines in a row, or one at the end.
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** The message for a stage: the Studio text, or the standard one when that is empty. */
export function templateFor(stage: FollowUpStage | null, saved: Partial<Record<FollowUpStage, string | null | undefined>> | null | undefined): string | null {
  if (!stage) return null
  const text = saved?.[stage]
  if (typeof text === 'string' && text.trim()) return text
  return DEFAULT_FOLLOW_UPS[stage] ?? null
}

/** "Friday 19 December", in Lagos time, when the window is open and closes in the future. */
export function scholarshipDeadline(window: { isOpen?: boolean | null; closesAt?: string | null } | null | undefined, now = Date.now()): string | null {
  if (!window?.isOpen || !window.closesAt) return null
  const at = Date.parse(window.closesAt)
  if (!Number.isFinite(at) || at <= now) return null
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Africa/Lagos' }).format(at).replace(',', '')
}

/** The applicant's resume link, without https:// so it reads cleanly in the message. */
export function resumeLink(resumeCode: string | null | undefined, frontendUrl = process.env.FRONTEND_URL ?? 'https://skillsair.com'): string | null {
  if (!resumeCode) return null
  const host = frontendUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  return `${host}/r/${resumeCode}`
}

/** wa.me link for the number (digits only) with the message typed in, if there is one. */
export function whatsappChatLink(phoneDigits: string, text: string | null): string {
  return text ? `https://wa.me/${phoneDigits}?text=${encodeURIComponent(text)}` : `https://wa.me/${phoneDigits}`
}
