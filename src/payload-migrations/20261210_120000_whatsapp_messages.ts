import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

/**
 * Studio → WhatsApp messages (10 Dec 2026): the follow-up typed in when the WhatsApp button on an
 * applicant's page is clicked, one per stage (src/globals/WhatsAppMessages.ts). Empty columns use
 * the standard messages in src/lib/whatsapp-followup.ts. Nothing else changes.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "whatsapp_messages" (
      "id" serial PRIMARY KEY NOT NULL,
      "new_applicant" varchar,
      "offer_viewed" varchar,
      "account_created" varchar,
      "paid" varchar,
      "updated_at" timestamp(3) with time zone,
      "created_at" timestamp(3) with time zone
    );
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`DROP TABLE IF EXISTS "whatsapp_messages";`)
}
