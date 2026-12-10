import type { Field, GlobalConfig } from 'payload'
import { STUDIO_GROUP } from '../admin/studio-config.js'
import { DEFAULT_FOLLOW_UPS, FOLLOW_UP_STAGES, STAGE_LABELS, type FollowUpStage } from '../lib/whatsapp-followup.js'

const DESCRIPTIONS: Record<FollowUpStage, string> = {
  newApplicant: 'Applied (or marked Contacted) but hasn’t opened their offer yet. Empty: blank chat.',
  offerViewed: 'Opened their offer but hasn’t created an account.',
  accountCreated: 'Created an account but hasn’t paid.',
  paid: 'Has paid. Empty: blank chat.',
}

function stageFields(stage: FollowUpStage): Field[] {
  return [
    {
      name: stage,
      type: 'textarea',
      label: STAGE_LABELS[stage],
      maxLength: 2000,
      defaultValue: DEFAULT_FOLLOW_UPS[stage],
      admin: { rows: 14, description: DESCRIPTIONS[stage] },
    },
    {
      name: `${stage}Preview`,
      type: 'ui',
      admin: { components: { Field: { path: '/src/admin/edit/whatsapp-messages#WhatsAppMessagePreview', clientProps: { stage } } } },
    },
  ]
}

/** The follow-up messages behind the WhatsApp button on each applicant's page (src/lib/whatsapp-followup.ts). */
export const WhatsAppMessages: GlobalConfig = {
  slug: 'whatsapp-messages',
  label: 'WhatsApp messages',
  admin: { group: STUDIO_GROUP.messaging, description: 'The message typed in for you when you click WhatsApp on an applicant’s page.' },
  access: {
    read: ({ req }) => req.user?.role === 'admin',
    update: ({ req }) => req.user?.role === 'admin',
  },
  fields: [
    { name: 'help', type: 'ui', admin: { components: { Field: '/src/admin/edit/whatsapp-messages#WhatsAppPlaceholderHelp' } } },
    ...FOLLOW_UP_STAGES.flatMap(stageFields),
  ],
}
