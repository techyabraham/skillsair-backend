import type { RenderedEmail } from './define.js'
import type { EmailKind } from './layout.js'
import { emailVerification } from './email-verification.js'
import { passwordReset } from './password-reset.js'
import { supportCode } from './support-code.js'
import { LIFECYCLE_TEMPLATES } from './lifecycle/index.js'
import { accountWelcome } from './account-welcome.js'
import { accountEnrolment } from './account-enrolment.js'
import { accountAccessExtended } from './account-access-extended.js'
import { accountAdminEnrolment } from './account-admin-enrolment.js'
import { leadDailySummary } from './account-lead-summary.js'
import { quizResult } from './quiz-result.js'
import { waitlistOpen } from './waitlist-open.js'

export { defineEmail, firstNameOf, type EmailTemplate, type RenderedEmail } from './define.js'

/** Every template, for the admin preview route and `npm run emails:preview`. */
export interface PreviewableTemplate {
  id: string
  kind: EmailKind
  track: string
  stepId: string
  renderSample(): RenderedEmail
}

export const emailTemplates: Record<string, PreviewableTemplate> = {
  [passwordReset.id]: passwordReset,
  [supportCode.id]: supportCode,
  [emailVerification.id]: emailVerification,
  [accountWelcome.id]: accountWelcome,
  [accountEnrolment.id]: accountEnrolment,
  [accountAccessExtended.id]: accountAccessExtended,
  [accountAdminEnrolment.id]: accountAdminEnrolment,
  [leadDailySummary.id]: leadDailySummary,
  [quizResult.id]: quizResult,
  [waitlistOpen.id]: waitlistOpen,
  ...LIFECYCLE_TEMPLATES,
}

export { emailVerification, passwordReset, supportCode, accountWelcome, accountEnrolment, accountAccessExtended, accountAdminEnrolment, leadDailySummary, quizResult, waitlistOpen }
