import type { CollectionConfig } from 'payload'
import { STUDIO_GROUP } from '../admin/studio-config.js'
import { assertSynced, syncScholarshipPlans } from '../lib/scholarship-plans.js'
import { MAX_SCHOLARSHIP_FEE, MIN_SCHOLARSHIP_FEE, isValidScholarshipFee } from '../lib/pricing.js'

/**
 * A limited-use code that lets a new learner start the Access Scholarship at the coupon's own
 * price instead of the current fee. Coupons only work while "Coupons are on" is ticked in
 * Scholarship window. The cap, the dates and the price are enforced on the server at checkout
 * (see coupons.ts); this is just where the owner sets them.
 */
export const ScholarshipCoupons: CollectionConfig = {
  slug: 'scholarship-coupons',
  labels: { singular: 'Scholarship coupon', plural: 'Scholarship coupons' },
  admin: {
    group: STUDIO_GROUP.revenue,
    useAsTitle: 'code',
    defaultColumns: ['code', 'label', 'startsAt', 'endsAt', 'maxRedemptions', 'isActive'],
    description: 'Limited codes for the ₦2,500 scholarship price. Uses are counted automatically; turn a code off at any time.',
  },
  access: {
    // Codes are not listed publicly. The site only ever asks whether one code is valid.
    read: ({ req }) => req.user?.role === 'admin',
    create: ({ req }) => req.user?.role === 'admin',
    update: ({ req }) => req.user?.role === 'admin',
    delete: ({ req }) => req.user?.role === 'admin',
  },
  hooks: {
    beforeValidate: [
      ({ data }) => {
        if (data && typeof data.code === 'string') data.code = data.code.trim().toUpperCase()
        return data
      },
    ],
    // Saving a coupon sets its price up for every programme (while coupons are on), in this save's
    // transaction. If Paystack cannot do it, the coupon is not saved and Studio says why.
    afterChange: [
      async ({ doc, req, context }) => {
        if (context?.skipPlanSync) return doc
        assertSynced(await syncScholarshipPlans(req.payload, { execute: true, req }))
        return doc
      },
    ],
  },
  fields: [
    {
      name: 'code',
      type: 'text',
      required: true,
      unique: true,
      index: true,
      admin: { description: 'Letters, numbers, dashes and underscores (4–32). Saved in capitals; learners can type it in any case. Example: START2500' },
      validate: (value: unknown) => (typeof value === 'string' && /^[A-Za-z0-9_-]{4,32}$/.test(value.trim()) ? true : 'Use 4–32 letters, numbers, dashes or underscores'),
    },
    { name: 'label', type: 'text', admin: { description: 'For your own reference, e.g. “End-of-year coupon”.' } },
    { name: 'isActive', type: 'checkbox', defaultValue: true, admin: { description: 'Untick to stop the code working immediately.' } },
    {
      type: 'row',
      fields: [
        { name: 'startsAt', type: 'date', required: true, admin: { date: { pickerAppearance: 'dayAndTime' } } },
        { name: 'endsAt', type: 'date', required: true, admin: { date: { pickerAppearance: 'dayAndTime' }, description: 'Real end of the offer. After this the code stops working, with no manual step.' } },
      ],
    },
    {
      name: 'maxRedemptions',
      type: 'number',
      required: true,
      defaultValue: 100,
      min: 1,
      admin: { description: 'How many learners can use it (one use per learner). A use is held for a short time while they pay, then counted once paid.' },
    },
    {
      name: 'price',
      type: 'number',
      label: 'Price a month (₦)',
      required: true,
      defaultValue: 2000,
      min: MIN_SCHOLARSHIP_FEE,
      max: MAX_SCHOLARSHIP_FEE,
      admin: {
        step: 100,
        description:
          'What learners using this code pay each month, in whole naira, before the Paystack fee (and VAT, if switched on). Saving sets the price up for every programme. It works only while "Coupons are on" is ticked in Scholarship window. Changing it later does not change what people who already used the code pay.',
      },
      validate: (value: unknown) =>
        isValidScholarshipFee(value) ? true : `Enter a whole number of naira between ₦${MIN_SCHOLARSHIP_FEE.toLocaleString('en-NG')} and ₦${MAX_SCHOLARSHIP_FEE.toLocaleString('en-NG')}`,
    },
    { name: 'notes', type: 'textarea' },
  ],
  timestamps: true,
}
