import type { GlobalConfig } from 'payload'
import { STUDIO_GROUP } from '../admin/studio-config.js'

export const ScholarshipWindow: GlobalConfig = {
  slug: 'scholarship-window',
  label: 'Scholarship window',
  admin: {
    group: STUDIO_GROUP.admissions,
    // The warning that used to be the description is the amber callout in WindowStatusPanel.
  },
  access: {
    // The window dates are public facts shown on the site; nothing here is sensitive.
    read: () => true,
    update: ({ req }) => req.user?.role === 'admin',
  },
  fields: [
    { name: 'status', type: 'ui', admin: { components: { Field: '/src/admin/edit/misc#WindowStatusPanel' } } },
    {
      type: 'row',
      fields: [
        { name: 'isOpen', type: 'checkbox', defaultValue: false, label: 'Scholarship window is open' },
        { name: 'laptopsPerCohort', type: 'number', defaultValue: 2, min: 0 },
      ],
    },
    {
      type: 'row',
      fields: [
        { name: 'opensAt', type: 'date', admin: { date: { pickerAppearance: 'dayAndTime' } } },
        {
          name: 'closesAt',
          type: 'date',
          admin: { date: { pickerAppearance: 'dayAndTime' }, description: 'Required while the window is open.' },
          validate: (value: unknown, { siblingData }: { siblingData: Record<string, unknown> }) => {
            if (siblingData?.isOpen && !value) return 'A closing date is required while the window is open'
            return true
          },
        },
      ],
    },
    {
      name: 'cohortLabel',
      type: 'text',
      admin: { description: 'Everyone who enrols between the cohort dates belongs to this cohort, whatever they paid.' },
    },
    {
      type: 'row',
      fields: [
        { name: 'cohortStartsAt', type: 'date' },
        { name: 'cohortEndsAt', type: 'date' },
      ],
    },
    {
      name: 'startOptions',
      type: 'array',
      label: 'Start dates learners can choose',
      admin: {
        description:
          'Learners can always start Immediately. Add the dates they can choose instead. Leave this empty to offer the next January, February and March (the 1st of each). Dates in the past are never offered.',
      },
      fields: [
        {
          type: 'row',
          fields: [
            { name: 'startsAt', type: 'date', required: true, admin: { date: { pickerAppearance: 'dayAndTime' }, description: 'When the programme opens (Lagos time).' } },
            { name: 'label', type: 'text', admin: { description: 'Optional, e.g. “February cohort”. Defaults to the month and year.' } },
            { name: 'enabled', type: 'checkbox', defaultValue: true },
          ],
        },
      ],
    },
    {
      type: 'row',
      fields: [
        { name: 'laptopApplicationsOpen', type: 'checkbox', defaultValue: false, label: 'Laptop applications are open', admin: { description: 'Shown in the certificate email (T9).' } },
        {
          name: 'laptopApplicationDeadline',
          type: 'date',
          admin: { date: { pickerAppearance: 'dayAndTime' }, description: 'Real deadline for this cohort’s laptop applications. Within 10 days, certificate email C2 is replaced by its deadline version.' },
        },
      ],
    },
  ],
}
