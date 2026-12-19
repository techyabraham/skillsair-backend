import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'

/**
 * Pulse: offer views (19 Dec 2026). See docs/PULSE.md.
 *
 * Adds 'offer_view' to pulse_events (one per applicant: the first time they open their offer) and
 * backfills applicants who have already viewed theirs. The time of a past first view isn't
 * stored anywhere, so the backfill uses the date the applicant applied (most open their offer
 * straight after applying). Offer views from this release on are timed exactly.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "pulse_events" DROP CONSTRAINT IF EXISTS "pulse_events_kind_check";
    ALTER TABLE "pulse_events" ADD CONSTRAINT "pulse_events_kind_check"
      CHECK ("kind" IN ('enrolment', 'renewal', 'registration', 'offer_view'));
  `)
  await db.execute(sql`
    INSERT INTO "pulse_events" ("key", "kind", "occurred_at", "course_title", "first_name")
    SELECT 'offer:' || l.id, 'offer_view', l.created_at, c.title, l.first_name
    FROM "leads" l LEFT JOIN "courses" c ON c.id = l.course_id
    WHERE coalesce(l.offer_view_count, 0) > 0
    ON CONFLICT ("key") DO NOTHING;
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DELETE FROM "pulse_events" WHERE "kind" = 'offer_view';
    ALTER TABLE "pulse_events" DROP CONSTRAINT IF EXISTS "pulse_events_kind_check";
    ALTER TABLE "pulse_events" ADD CONSTRAINT "pulse_events_kind_check"
      CHECK ("kind" IN ('enrolment', 'renewal', 'registration'));
  `)
}
