import type { CollectionConfig } from 'payload'
import { STUDIO_GROUP } from '../admin/studio-config.js'

export const Plans: CollectionConfig = {
  slug: 'plans', labels: { singular: 'Plan', plural: 'Plans' },
  admin: {
    group: STUDIO_GROUP.revenue,
    useAsTitle: 'name',
    defaultColumns: ['name', 'course', 'kind', 'scholarshipTier', 'price', 'paystackPlanCode', 'isActive'],
  },
  access: {
    read: () => true,
    create: ({ req }) => req.user?.role === 'admin',
    update: ({ req }) => req.user?.role === 'admin',
    delete: ({ req }) => req.user?.role === 'admin',
  },
  fields: [
    { name: 'name', type: 'text', required: true },
    { name: 'description', type: 'textarea' },
    { name: 'course', type: 'relationship', relationTo: 'courses', required: true },
    { name: 'price', type: 'number', required: true, min: 0, admin: { components: { Cell: '/src/admin/cells/cells#PlanPriceCell' } } },
    {
      name: 'interval',
      type: 'select',
      required: true,
      options: [
        { label: 'Monthly', value: 'monthly' },
        { label: 'Annually', value: 'annually' },
      ],
    },
    {
      name: 'kind',
      type: 'select',
      required: true,
      defaultValue: 'standard',
      options: [
        { label: 'Access Scholarship (only while a window is open)', value: 'scholarship' },
        { label: 'Standard', value: 'standard' },
      ],
      admin: {
        description:
          'Scholarship plans can only be started while a scholarship window is open (or by a learner whose locked rate they are). Learners who subscribed keep their rate.',
        components: { Cell: '/src/admin/cells/cells#PlanKindValueCell' },
      },
    },
    {
      name: 'scholarshipTier',
      type: 'select',
      label: 'Scholarship tier',
      options: [
        { label: 'Legacy (₦2,000): only learners who joined before the year-end cohort', value: 'legacy' },
        { label: 'Current: new learners while a window is open, at the fee set in Scholarship window', value: 'current' },
        { label: 'Coupon: only with a valid coupon, at that coupon\'s price', value: 'coupon' },
      ],
      admin: {
        condition: (data) => data?.kind === 'scholarship',
        description:
          'Decides who may start this plan. Legacy is never sold to new learners and never carries VAT. Current and coupon plans carry VAT only while it is switched on (VAT_RATE). Each programme has one active current plan: saving a new fee in Scholarship window creates it and switches the old one off. You normally never need to edit plans by hand.',
      },
      validate: (value: unknown, { siblingData }: { siblingData: Record<string, unknown> }) => {
        if (siblingData?.kind === 'scholarship' && !value) return 'Choose the scholarship tier for this plan'
        return true
      },
    },
    { name: 'paystackPlanCode', type: 'text', admin: { components: { Cell: '/src/admin/cells/cells#PaystackCodeCell' } } },
    {
      name: 'features',
      type: 'array',
      fields: [{ name: 'feature', type: 'text', required: true }],
    },
    { name: 'isActive', type: 'checkbox', defaultValue: true },
  ],
  hooks: {
    // One active plan per programme and scholarship tier, so "the current plan" is never ambiguous.
    // Coupon plans are one per price instead, because each coupon carries its own price.
    beforeChange: [
      async ({ data, originalDoc, req, operation }) => {
        const next = { ...(originalDoc ?? {}), ...data } as { id?: number; kind?: string; scholarshipTier?: string; course?: unknown; isActive?: boolean | null; interval?: string; price?: number }
        if (next.kind !== 'scholarship' || !next.scholarshipTier || next.isActive === false) return data
        const courseId = typeof next.course === 'object' && next.course !== null ? (next.course as { id: number }).id : next.course
        const clash = await req.payload.find({
          collection: 'plans',
          where: {
            and: [
              { course: { equals: courseId } },
              { kind: { equals: 'scholarship' } },
              { scholarshipTier: { equals: next.scholarshipTier } },
              { interval: { equals: next.interval ?? 'monthly' } },
              { isActive: { equals: true } },
              ...(next.scholarshipTier === 'coupon' ? [{ price: { equals: next.price } }] : []),
              ...(operation === 'update' && originalDoc?.id ? [{ id: { not_equals: originalDoc.id } }] : []),
            ],
          },
          limit: 1,
          depth: 0,
          overrideAccess: true,
          req,
        })
        if (clash.totalDocs) throw new Error(`This programme already has an active ${next.scholarshipTier} scholarship plan${next.scholarshipTier === 'coupon' ? ' at that price' : ''}. Switch the other one off first.`)
        return data
      },
    ],
  },
  timestamps: true,
}
