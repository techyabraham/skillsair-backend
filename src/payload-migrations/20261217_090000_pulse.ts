import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

/**
 * Pulse, the owner's live numbers app at /pulse (17 Dec 2026). See docs/PULSE.md.
 *
 * - pulse_events: one row per enrolment, renewal or registration, keyed so a retried webhook or a
 *   re-run fulfilment never counts twice. Plain tables (not Payload collections): only the Pulse
 *   endpoints read them.
 * - pulse_devices: the owner's phones and browsers that receive a push notification per enrolment.
 *
 * Backfill, from the data that already exists:
 * - enrolments: successful subscription and programme orders that are not month-by-month renewals;
 * - renewals: transfer renewals (orders that renew a subscription). Card renewals leave no order,
 *   so they are counted from this release onwards;
 * - registrations: the first time each email address appeared, as an applicant or a learner
 *   account (staff accounts excluded).
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "pulse_events" (
      "id" serial PRIMARY KEY NOT NULL,
      "key" varchar NOT NULL,
      "kind" varchar NOT NULL CHECK ("kind" IN ('enrolment', 'renewal', 'registration')),
      "occurred_at" timestamp(3) with time zone NOT NULL,
      "amount" numeric,
      "course_title" varchar,
      "first_name" varchar,
      "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "pulse_events_key_idx" ON "pulse_events" USING btree ("key");
    CREATE INDEX IF NOT EXISTS "pulse_events_occurred_at_idx" ON "pulse_events" USING btree ("occurred_at");
    CREATE INDEX IF NOT EXISTS "pulse_events_kind_occurred_at_idx" ON "pulse_events" USING btree ("kind", "occurred_at");

    CREATE TABLE IF NOT EXISTS "pulse_devices" (
      "id" serial PRIMARY KEY NOT NULL,
      "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "endpoint" text NOT NULL,
      "p256dh" text NOT NULL,
      "auth" text NOT NULL,
      "label" varchar,
      "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
      "last_sent_at" timestamp(3) with time zone
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "pulse_devices_endpoint_idx" ON "pulse_devices" USING btree ("endpoint");
  `)

  await db.execute(sql`
    INSERT INTO "pulse_events" ("key", "kind", "occurred_at", "amount", "course_title", "first_name")
    SELECT
      CASE WHEN o.metadata ->> 'renewsSubscriptionId' IS NULL THEN 'enrol:' ELSE 'renewal:' END || o.reference,
      CASE WHEN o.metadata ->> 'renewsSubscriptionId' IS NULL THEN 'enrolment' ELSE 'renewal' END,
      coalesce(o.paid_at, o.created_at), o.amount, c.title, u.first_name
    FROM "orders" o
    LEFT JOIN "courses" c ON c.id = o.course_id
    LEFT JOIN "users" u ON u.id = o.user_id
    WHERE o.status = 'success' AND o.type IN ('subscription', 'course')
    ON CONFLICT ("key") DO NOTHING;
  `)

  await db.execute(sql`
    INSERT INTO "pulse_events" ("key", "kind", "occurred_at", "first_name")
    SELECT 'reg:' || encode(sha256(convert_to(e.email, 'UTF8')), 'hex'), 'registration', min(e.at), min(e.first_name)
    FROM (
      SELECT lower(trim(l.email)) AS email, l.created_at AS at, l.first_name FROM "leads" l
      UNION ALL
      SELECT lower(trim(u.email)), u.created_at, u.first_name FROM "users" u WHERE u.role = 'student'
    ) e
    WHERE e.email IS NOT NULL AND e.email <> ''
    GROUP BY e.email
    ON CONFLICT ("key") DO NOTHING;
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DROP TABLE IF EXISTS "pulse_devices";
    DROP TABLE IF EXISTS "pulse_events";
  `)
}
