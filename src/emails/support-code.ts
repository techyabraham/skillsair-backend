import { defineEmail, firstNameOf } from './define.js'

export interface SupportCodeData {
  firstName: string
  code: string
}

/** Account email: the 6-digit code that proves a chat visitor owns this address. Sent only because they asked for it in the chat. */
export const supportCode = defineEmail({
  id: 'support-code',
  kind: 'transactional',
  track: 'T',
  stepId: 'support_code',
  sample: { firstName: 'Tobi', code: '482913' } as SupportCodeData,
  copy: {
    subject: { label: 'Subject', kind: 'subject', default: 'Your SkillsAir chat code: {{code}}' },
    preheader: { label: 'Preview text', kind: 'preheader', default: 'Type this code in the chat. It works for 10 minutes.' },
    greeting: { label: 'Greeting', default: 'Hi {{firstName}},' },
    intro: { label: 'Opening line', default: 'You asked SkillsAir support about your account. Type this code in the chat so we know it’s you:' },
    codeLine: { label: 'Code line', default: '{{code}}' },
    expiry: { label: 'Expiry', default: 'It works for 10 minutes. Never share it with anyone outside the SkillsAir chat.' },
    ignore: { label: 'If they didn’t ask', default: "If you didn't ask for this, you can ignore this email. Nobody can see your account without the code." },
  },
  vars: (data) => ({ firstName: firstNameOf(data.firstName), code: data.code }),
  varDocs: { firstName: 'Their first name ("there" when we don’t know it)', code: 'The 6-digit code' },
  subject: (_data, c) => c.subject(),
  preheader: (_data, c) => c.preheader(),
  body: (_data, c) => ({
    blocks: [c.greeting(), c.intro(), c.codeLine(), c.expiry(), c.ignore()],
  }),
})
