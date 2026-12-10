import type { GlobalConfig } from 'payload'
import { STUDIO_GROUP } from '../admin/studio-config.js'
import { assertSynced, syncScholarshipPlans } from '../lib/scholarship-plans.js'
import { DEFAULT_SCHOLARSHIP_FEE, MAX_SCHOLARSHIP_FEE, MIN_SCHOLARSHIP_FEE, isValidScholarshipFee } from '../lib/pricing.js'

export const ScholarshipWindow: GlobalConfig = {
  slug: 'scholarship-window',
  label: 'Scholarship window',
  admin: {
    group: STUDIO_GROUP.admissions,
    // The warning that used to be the description is the amber callout in WindowStatusPanel.
  },
  hooks: {
    // Saving sets the price up: a new Paystack plan for every programme at the fee, and the old
    // plan switched off (learners on it keep it). It runs in this save's transaction, so if
    // Paystack cannot set it up for every programme, nothing is saved and Studio says why.
    // Tests that only need the window pass `context: { skipPlanSync: true }`.
    afterChange: [
      async ({ doc, req, context }) => {
        if (context?.skipPlanSync) return doc
        const fee = Number((doc as { scholarshipPrice?: unknown }).scholarshipPrice)
        if (!isValidScholarshipFee(fee)) return doc
        assertSynced(await syncScholarshipPlans(req.payload, { execute: true, fee, couponsEnabled: (doc as { couponsEnabled?: boolean }).couponsEnabled === true, req }))
        return doc
      },
    ],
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
        {
          name: 'scholarshipPrice',
          type: 'number',
          label: 'Scholarship fee per month (₦)',
          defaultValue: DEFAULT_SCHOLARSHIP_FEE,
          required: true,
          min: MIN_SCHOLARSHIP_FEE,
          max: MAX_SCHOLARSHIP_FEE,
          admin: {
            step: 100,
            description:
              'What new learners pay each month, in whole naira. The Paystack fee is added on top at checkout (and VAT, only if it has been switched on with VAT_RATE). Saving a new fee sets up the new price for every programme. Learners who already joined keep the fee they joined on. Nothing changes for them.',
          },
          validate: (value: unknown) =>
            isValidScholarshipFee(value) ? true : `Enter a whole number of naira between ₦${MIN_SCHOLARSHIP_FEE.toLocaleString('en-NG')} and ₦${MAX_SCHOLARSHIP_FEE.toLocaleString('en-NG')}`,
        },
        {
          name: 'couponsEnabled',
          type: 'checkbox',
          defaultValue: false,
          label: 'Coupons are on',
          admin: {
            description:
              'The master switch. Off: no coupon code works, and no page or email mentions one. On: codes from Scholarship coupons work until they end or run out. You can turn this off at any time.',
          },
        },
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
