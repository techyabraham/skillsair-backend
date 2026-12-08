import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

/**
 * Year-end cohort (2 Dec 2026):
 * - plans.scholarship_tier: legacy ₦2,000 / current ₦3,000 / coupon ₦2,500. Every existing
 *   scholarship plan is backfilled as `legacy`, so existing learners' rate cannot change and the
 *   old plan can no longer be sold to anyone else.
 * - subscriptions.starts_at: the date a learner chose to start (immediately = null).
 * - scholarship_window.start_options: the dated starts a learner can choose.
 * - scholarship_coupons + coupon_redemptions: the limited ₦2,500 code and who has used it.
 *   A partial unique index allows one live (reserved or redeemed) use per learner per code.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    CREATE TYPE "public"."enum_plans_scholarship_tier" AS ENUM('legacy', 'current', 'coupon');
    ALTER TABLE "plans" ADD COLUMN "scholarship_tier" "enum_plans_scholarship_tier";
    UPDATE "plans" SET "scholarship_tier" = 'legacy' WHERE "kind" = 'scholarship';

    ALTER TABLE "subscriptions" ADD COLUMN "starts_at" timestamp(3) with time zone;

    CREATE TABLE "scholarship_window_start_options" (
      "_order" integer NOT NULL,
      "_parent_id" integer NOT NULL,
      "id" varchar PRIMARY KEY NOT NULL,
      "starts_at" timestamp(3) with time zone NOT NULL,
      "label" varchar,
      "enabled" boolean DEFAULT true
    );
    ALTER TABLE "scholarship_window_start_options" ADD CONSTRAINT "scholarship_window_start_options_parent_id_fk" FOREIGN KEY ("_parent_id") REFERENCES "public"."scholarship_window"("id") ON DELETE cascade ON UPDATE no action;
    CREATE INDEX "scholarship_window_start_options_order_idx" ON "scholarship_window_start_options" USING btree ("_order");
    CREATE INDEX "scholarship_window_start_options_parent_id_idx" ON "scholarship_window_start_options" USING btree ("_parent_id");

    CREATE TABLE "scholarship_coupons" (
      "id" serial PRIMARY KEY NOT NULL,
      "code" varchar NOT NULL,
      "label" varchar,
      "is_active" boolean DEFAULT true,
      "starts_at" timestamp(3) with time zone NOT NULL,
      "ends_at" timestamp(3) with time zone NOT NULL,
      "max_redemptions" numeric DEFAULT 100 NOT NULL,
      "notes" varchar,
      "updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
      "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
    );
    CREATE UNIQUE INDEX "scholarship_coupons_code_idx" ON "scholarship_coupons" USING btree ("code");
    CREATE INDEX "scholarship_coupons_updated_at_idx" ON "scholarship_coupons" USING btree ("updated_at");
    CREATE INDEX "scholarship_coupons_created_at_idx" ON "scholarship_coupons" USING btree ("created_at");

    CREATE TYPE "public"."enum_coupon_redemptions_status" AS ENUM('reserved', 'redeemed', 'released');
    CREATE TABLE "coupon_redemptions" (
      "id" serial PRIMARY KEY NOT NULL,
      "coupon_id" integer NOT NULL,
      "user_id" integer NOT NULL,
      "plan_id" integer,
      "order_id" integer,
      "status" "enum_coupon_redemptions_status" DEFAULT 'reserved' NOT NULL,
      "reserved_until" timestamp(3) with time zone,
      "redeemed_at" timestamp(3) with time zone,
      "updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
      "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
    );
    ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_coupon_id_scholarship_coupons_id_fk" FOREIGN KEY ("coupon_id") REFERENCES "public"."scholarship_coupons"("id") ON DELETE cascade ON UPDATE no action;
    ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
    ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE set null ON UPDATE no action;
    ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;
    CREATE INDEX "coupon_redemptions_coupon_idx" ON "coupon_redemptions" USING btree ("coupon_id");
    CREATE INDEX "coupon_redemptions_user_idx" ON "coupon_redemptions" USING btree ("user_id");
    CREATE INDEX "coupon_redemptions_plan_idx" ON "coupon_redemptions" USING btree ("plan_id");
    CREATE INDEX "coupon_redemptions_order_idx" ON "coupon_redemptions" USING btree ("order_id");
    CREATE INDEX "coupon_redemptions_status_idx" ON "coupon_redemptions" USING btree ("status");
    CREATE INDEX "coupon_redemptions_updated_at_idx" ON "coupon_redemptions" USING btree ("updated_at");
    CREATE INDEX "coupon_redemptions_created_at_idx" ON "coupon_redemptions" USING btree ("created_at");
    CREATE UNIQUE INDEX "coupon_redemptions_one_live_use_idx" ON "coupon_redemptions" USING btree ("coupon_id", "user_id") WHERE "status" IN ('reserved', 'redeemed');

    ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "scholarship_coupons_id" integer;
    ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "coupon_redemptions_id" integer;
    ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_scholarship_coupons_fk" FOREIGN KEY ("scholarship_coupons_id") REFERENCES "public"."scholarship_coupons"("id") ON DELETE cascade ON UPDATE no action;
    ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_coupon_redemptions_fk" FOREIGN KEY ("coupon_redemptions_id") REFERENCES "public"."coupon_redemptions"("id") ON DELETE cascade ON UPDATE no action;
    CREATE INDEX "payload_locked_documents_rels_scholarship_coupons_id_idx" ON "payload_locked_documents_rels" USING btree ("scholarship_coupons_id");
    CREATE INDEX "payload_locked_documents_rels_coupon_redemptions_id_idx" ON "payload_locked_documents_rels" USING btree ("coupon_redemptions_id");
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_scholarship_coupons_fk";
    ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_coupon_redemptions_fk";
    DROP INDEX IF EXISTS "payload_locked_documents_rels_scholarship_coupons_id_idx";
    DROP INDEX IF EXISTS "payload_locked_documents_rels_coupon_redemptions_id_idx";
    ALTER TABLE "payload_locked_documents_rels" DROP COLUMN IF EXISTS "scholarship_coupons_id";
    ALTER TABLE "payload_locked_documents_rels" DROP COLUMN IF EXISTS "coupon_redemptions_id";
    DROP TABLE IF EXISTS "coupon_redemptions" CASCADE;
    DROP TYPE IF EXISTS "public"."enum_coupon_redemptions_status";
    DROP TABLE IF EXISTS "scholarship_coupons" CASCADE;
    DROP TABLE IF EXISTS "scholarship_window_start_options" CASCADE;
    ALTER TABLE "subscriptions" DROP COLUMN IF EXISTS "starts_at";
    ALTER TABLE "plans" DROP COLUMN IF EXISTS "scholarship_tier";
    DROP TYPE IF EXISTS "public"."enum_plans_scholarship_tier";
  `)
}
