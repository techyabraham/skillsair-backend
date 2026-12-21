import type { CollectionAfterChangeHook } from 'payload'
import { afterCommit } from '../lib/after-commit.js'
import { recordAccount, recordApplicant } from '../lib/pulse.js'

/**
 * Pulse (docs/PULSE.md). Runs after the save commits, so it never slows or fails a signup.
 * - leads: someone gave their details (offer page, quiz, curriculum request, contact form...).
 * - users: a learner created their account (staff accounts don't count).
 */
export const pulseApplicant: CollectionAfterChangeHook = ({ doc, operation, req }) => {
  if (operation !== 'create') return doc
  const lead = doc as { id: number; firstName?: string; source?: string; course?: unknown; createdAt?: string }
  const payload = req.payload
  afterCommit('pulse-applicant', () =>
    recordApplicant(payload, { id: lead.id, firstName: lead.firstName ?? null, source: lead.source ?? null, course: lead.course, createdAt: lead.createdAt ?? null }),
  )
  return doc
}

export const pulseAccount: CollectionAfterChangeHook = ({ doc, operation, req }) => {
  if (operation !== 'create') return doc
  const user = doc as { id: number; firstName?: string; role?: string; createdAt?: string }
  const payload = req.payload
  afterCommit('pulse-account', () =>
    recordAccount(payload, { id: user.id, firstName: user.firstName ?? null, role: user.role ?? null, createdAt: user.createdAt ?? null }),
  )
  return doc
}
