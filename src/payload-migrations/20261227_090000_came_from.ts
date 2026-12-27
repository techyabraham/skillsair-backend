import { MigrateDownArgs, MigrateUpArgs, sql } from '@payloadcms/db-postgres'
import { legacyLeadCameFrom } from '../lib/came-from.js'

/**
 * Where they came from (27 Dec 2026, docs/SOURCES.md): the first visit and the latest visit, with
 * full links, on applicants, accounts, orders and enrolments.
 * Backfill: applicants from what they already recorded (tracking tags, referring site, landing
 * page); accounts, orders and enrolments from the person's earliest applicant record.
 */
const TABLES = ['leads', 'users', 'orders', 'enrollments'] as const
const TEXT = ['came_from', 'came_from_campaign', 'came_from_ad', 'first_link', 'first_referrer', 'latest_from', 'latest_campaign', 'latest_ad', 'latest_link', 'latest_referrer'] as const
const DATES = ['first_visit_at', 'latest_visit_at'] as const
const COPY = [...TEXT, ...DATES]

export async function up({ db }: MigrateUpArgs): Promise<void> {
  for (const table of TABLES) {
    for (const column of TEXT) await db.execute(sql.raw(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" varchar;`))
    for (const column of DATES) await db.execute(sql.raw(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" timestamp(3) with time zone;`))
    await db.execute(sql.raw(`CREATE INDEX IF NOT EXISTS "${table}_came_from_idx" ON "${table}" USING btree ("came_from");`))
  }

  // Applicants: their older fields, described the same way as new visits.
  const leads = await db.execute(sql`
    SELECT id, utm_source, utm_medium, utm_campaign, utm_content, referrer, landing_path
    FROM leads
    WHERE came_from IS NULL
      AND (utm_source IS NOT NULL OR utm_medium IS NOT NULL OR utm_campaign IS NOT NULL OR utm_content IS NOT NULL OR referrer IS NOT NULL OR landing_path IS NOT NULL)`)
  for (const row of leads.rows as Array<Record<string, string | null>>) {
    const d = legacyLeadCameFrom({
      utm: { source: row.utm_source, medium: row.utm_medium, campaign: row.utm_campaign, content: row.utm_content },
      referrer: row.referrer,
      landingPath: row.landing_path,
    })
    if (!d.cameFrom) continue
    await db.execute(sql`
      UPDATE leads SET
        came_from = ${d.cameFrom}, came_from_campaign = ${d.cameFromCampaign ?? null}, came_from_ad = ${d.cameFromAd ?? null},
        first_link = ${d.firstLink ?? null}, first_referrer = ${d.firstReferrer ?? null},
        latest_from = ${d.latestFrom ?? null}, latest_campaign = ${d.latestCampaign ?? null}, latest_ad = ${d.latestAd ?? null},
        latest_link = ${d.latestLink ?? null}, latest_referrer = ${d.latestReferrer ?? null}
      WHERE id = ${Number(row.id)} AND came_from IS NULL`)
  }

  // Accounts: their earliest applicant record (linked, or the same email).
  const set = COPY.map((c) => `"${c}" = src."${c}"`).join(', ')
  const pick = COPY.map((c) => `l."${c}"`).join(', ')
  await db.execute(sql.raw(`
    UPDATE users u SET ${set}
    FROM (
      SELECT DISTINCT ON (u2.id) u2.id AS uid, ${pick}
      FROM users u2
      JOIN leads l ON (l.user_id = u2.id OR lower(l.email) = lower(u2.email)) AND l.came_from IS NOT NULL
      ORDER BY u2.id, l.created_at
    ) src
    WHERE u.id = src.uid AND u.came_from IS NULL;`))

  // Orders and enrolments: the person's account.
  const fromUser = COPY.map((c) => `"${c}" = u."${c}"`).join(', ')
  await db.execute(sql.raw(`UPDATE orders o SET ${fromUser} FROM users u WHERE o.user_id = u.id AND o.came_from IS NULL AND u.came_from IS NOT NULL;`))
  await db.execute(sql.raw(`UPDATE enrollments e SET ${fromUser} FROM users u WHERE e.student_id = u.id AND e.came_from IS NULL AND u.came_from IS NOT NULL;`))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  for (const table of TABLES) {
    await db.execute(sql.raw(`DROP INDEX IF EXISTS "${table}_came_from_idx";`))
    for (const column of COPY) await db.execute(sql.raw(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "${column}";`))
  }
}
