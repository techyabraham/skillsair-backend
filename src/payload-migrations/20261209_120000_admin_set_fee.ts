import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

/**
 * The scholarship fee is set in Studio from now on (9 Dec 2026):
 * - scholarship_window.scholarship_price: the monthly fee new learners pay (default ₦2,500).
 * - scholarship_window.coupons_enabled: the master coupon switch (off by default).
 * - scholarship_coupons.price: the monthly price a coupon gives. Coupons that already exist were
 *   created at ₦2,500, so they keep that price.
 * Nothing about existing learners, plans or subscriptions changes.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "scholarship_window" ADD COLUMN IF NOT EXISTS "scholarship_price" numeric DEFAULT 2500;
    ALTER TABLE "scholarship_window" ADD COLUMN IF NOT EXISTS "coupons_enabled" boolean DEFAULT false;
    ALTER TABLE "scholarship_coupons" ADD COLUMN IF NOT EXISTS "price" numeric DEFAULT 2500 NOT NULL;
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "scholarship_coupons" DROP COLUMN IF EXISTS "price";
    ALTER TABLE "scholarship_window" DROP COLUMN IF EXISTS "coupons_enabled";
    ALTER TABLE "scholarship_window" DROP COLUMN IF EXISTS "scholarship_price";
  `)
}
