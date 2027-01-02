import type { Payload } from 'payload'

/**
 * The all-access test account (docs/ALL-ACCESS.md): one learner account the owner uses to see
 * what learners see and check reported problems. It can open every programme without enrolling
 * or paying, mark lessons done without watching, open every quiz and the final exam without
 * finishing the programme or buying the certificate, and preview each certificate.
 *
 * Nothing is created for it that other systems count or act on: no enrolments, orders,
 * subscriptions, entitlements or real certificates (so no emails, Pulse numbers, metrics,
 * commissions or public certificate checks). What it does as a learner (lessons watched, quiz
 * answers) is saved under its own account like any learner's.
 *
 * Which account: ALL_ACCESS_EMAILS (comma-separated), else the owner's test address. It never
 * gives Studio or admin rights.
 */
const DEFAULT_EMAILS = 'abainfotech1@gmail.com'

export function allAccessEmails(): Set<string> {
  const raw = process.env.ALL_ACCESS_EMAILS ?? DEFAULT_EMAILS
  return new Set(raw.split(',').map((email) => email.trim().toLowerCase()).filter(Boolean))
}

export function isAllAccessEmail(email: unknown): boolean {
  return typeof email === 'string' && allAccessEmails().has(email.trim().toLowerCase())
}

/** The test accounts' ids, looked up by email and kept for 10 minutes (no extra read per request). */
let cached: { at: number; ids: Set<string>; key: string } | null = null
const CACHE_MS = 10 * 60 * 1000

async function allAccessIds(payload: Payload): Promise<Set<string>> {
  const emails = [...allAccessEmails()]
  const key = emails.join(',')
  if (cached && cached.key === key && Date.now() - cached.at < CACHE_MS) return cached.ids
  let ids = new Set<string>()
  if (emails.length) {
    const found = await payload.find({
      collection: 'users',
      where: { and: [{ email: { in: emails } }, { isActive: { not_equals: false } }] },
      limit: 10,
      depth: 0,
      overrideAccess: true,
      select: { email: true },
    } as never).catch(() => null)
    ids = new Set((found?.docs ?? []).filter((doc) => isAllAccessEmail((doc as { email?: string }).email)).map((doc) => String(doc.id)))
  }
  cached = { at: Date.now(), ids, key }
  return ids
}

/** For tests: forget the cached ids. */
export function resetAllAccessCache(): void {
  cached = null
}

/** By account id. Never throws: if the lookup fails, the account isn't treated as all-access. */
export async function isAllAccessUser(payload: Payload, userId: number | string | null | undefined): Promise<boolean> {
  if (userId === null || userId === undefined || userId === '') return false
  if (!allAccessEmails().size) return false
  return (await allAccessIds(payload)).has(String(userId))
}
