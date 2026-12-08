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
        { label: '₦2,000 legacy: only learners who joined before the year-end cohort', value: 'legacy' },
        { label: '₦3,000 current: new learners while a window is open', value: 'current' },
        { label: '₦2,500 coupon: only with a valid year-end coupon', value: 'coupon' },
      ],
      admin: {
        condition: (data) => data?.kind === 'scholarship',
        description:
          'Decides who may start this plan. Legacy is never sold to new learners and carries no VAT. Current and coupon plans carry 7.5% VAT. Each programme should have one active plan of each tier.',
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
    beforeChange: [
      async ({ data, originalDoc, req, operation }) => {
        const next = { ...(originalDoc ?? {}), ...data } as { id?: number; kind?: string; scholarshipTier?: string; course?: unknown; isActive?: boolean | null; interval?: string }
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
              ...(operation === 'update' && originalDoc?.id ? [{ id: { not_equals: originalDoc.id } }] : []),
            ],
          },
          limit: 1,
          depth: 0,
          overrideAccess: true,
          req,
        })
        if (clash.totalDocs) throw new Error(`This programme already has an active ${next.scholarshipTier} scholarship plan. Switch the other one off first.`)
        return data
      },
    ],
  },
  timestamps: true,
}
