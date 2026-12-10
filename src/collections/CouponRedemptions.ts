import type { CollectionConfig } from 'payload'
import { STUDIO_GROUP } from '../admin/studio-config.js'

/**
 * One row per learner who has used (or is in the middle of using) a coupon. Written only by the
 * server. `reserved` holds a place while the learner pays (released if they never do),
 * `redeemed` is a paid use, `released` is a hold that was given back.
 */
export const CouponRedemptions: CollectionConfig = {
  slug: 'coupon-redemptions',
  labels: { singular: 'Coupon redemption', plural: 'Coupon redemptions' },
  admin: {
    group: STUDIO_GROUP.revenue,
    defaultColumns: ['coupon', 'user', 'status', 'reservedUntil', 'redeemedAt', 'createdAt'],
  },
  access: {
    read: ({ req }) => req.user?.role === 'admin',
    create: () => false,
    update: () => false,
    delete: ({ req }) => req.user?.role === 'admin',
  },
  fields: [
    { name: 'coupon', type: 'relationship', relationTo: 'scholarship-coupons', required: true, index: true },
    { name: 'user', type: 'relationship', relationTo: 'users', required: true, index: true, label: 'Learner' },
    { name: 'plan', type: 'relationship', relationTo: 'plans' },
    { name: 'order', type: 'relationship', relationTo: 'orders' },
    {
      name: 'status',
      type: 'select',
      required: true,
      defaultValue: 'reserved',
      index: true,
      options: [
        { label: 'Reserved (paying)', value: 'reserved' },
        { label: 'Redeemed (paid)', value: 'redeemed' },
        { label: 'Released (not used)', value: 'released' },
      ],
    },
    { name: 'reservedUntil', type: 'date' },
    { name: 'redeemedAt', type: 'date' },
  ],
  timestamps: true,
}
