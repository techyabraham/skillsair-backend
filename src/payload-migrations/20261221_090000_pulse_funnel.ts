import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

/**
 * Pulse funnel (21 Dec 2026). See docs/PULSE.md.
 *
 * "Registrations" (one per email) is replaced by two live numbers:
 * - applicant: someone gave their details on any form (one per lead), with the form in `source`;
 * - account: a learner created their SkillsAir account (one per student user).
 * Both are backfilled with their exact creation times. Old 'registration' rows are kept, unused.
 * "Where people stopped" is computed live from leads, users and orders, so it needs no table.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "pulse_events" ADD COLUMN IF NOT EXISTS "source" varchar;
    ALTER TABLE "pulse_events" DROP CONSTRAINT IF EXISTS "pulse_events_kind_check";
    ALTER TABLE "pulse_events" ADD CONSTRAINT "pulse_events_kind_check"
      CHECK ("kind" IN ('enrolment', 'renewal', 'registration', 'applicant', 'account'));
  `)
  await db.execute(sql`
    INSERT INTO "pulse_events" ("key", "kind", "occurred_at", "course_title", "first_name", "source")
    SELECT 'applicant:' || l.id, 'applicant', l.created_at, c.title, l.first_name, l.source::text
    FROM "leads" l LEFT JOIN "courses" c ON c.id = l.course_id
    ON CONFLICT ("key") DO NOTHING;
  `)
  await db.execute(sql`
    INSERT INTO "pulse_events" ("key", "kind", "occurred_at", "first_name")
    SELECT 'account:' || u.id, 'account', u.created_at, u.first_name
    FROM "users" u WHERE u.role = 'student'
    ON CONFLICT ("key") DO NOTHING;
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DELETE FROM "pulse_events" WHERE "kind" IN ('applicant', 'account');
    ALTER TABLE "pulse_events" DROP CONSTRAINT IF EXISTS "pulse_events_kind_check";
    ALTER TABLE "pulse_events" ADD CONSTRAINT "pulse_events_kind_check"
      CHECK ("kind" IN ('enrolment', 'renewal', 'registration'));
    ALTER TABLE "pulse_events" DROP COLUMN IF EXISTS "source";
  `)
}
