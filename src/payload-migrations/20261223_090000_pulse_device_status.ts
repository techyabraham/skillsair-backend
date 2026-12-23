import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

/**
 * Pulse alert check (23 Dec 2026): the last push error per phone, shown in the app's alert check.
 * See docs/PULSE.md.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "pulse_devices" ADD COLUMN IF NOT EXISTS "last_error" varchar;
    ALTER TABLE "pulse_devices" ADD COLUMN IF NOT EXISTS "last_error_at" timestamp(3) with time zone;
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "pulse_devices" DROP COLUMN IF EXISTS "last_error_at";
    ALTER TABLE "pulse_devices" DROP COLUMN IF EXISTS "last_error";
  `)
}
