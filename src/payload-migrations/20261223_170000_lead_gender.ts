import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

/** Apply form gender (23 Dec 2026): Male or Female. Reporting and support only; it never decides who qualifies. */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    DO $$ BEGIN
      CREATE TYPE "public"."enum_leads_gender" AS ENUM('male', 'female');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
    ALTER TABLE "leads" ADD COLUMN IF NOT EXISTS "gender" "enum_leads_gender";
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "leads" DROP COLUMN IF EXISTS "gender";
    DROP TYPE IF EXISTS "public"."enum_leads_gender";
  `)
}
