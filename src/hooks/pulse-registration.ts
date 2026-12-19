import type { CollectionAfterChangeHook } from 'payload'
import { afterCommit } from '../lib/after-commit.js'
import { recordOfferView, recordRegistration } from '../lib/pulse.js'

/**
 * Pulse: a new applicant (leads) or learner account (users) is a registration, counted once per
 * email address. Runs after the save commits, so it never slows or fails the signup.
 */
export const pulseRegistration: CollectionAfterChangeHook = ({ doc, operation, req }) => {
  if (operation !== 'create') return doc
  const person = doc as { email?: string; firstName?: string; createdAt?: string; role?: string }
  const payload = req.payload
  afterCommit('pulse-registration', () =>
    recordRegistration(payload, {
      email: person.email ?? null,
      firstName: person.firstName ?? null,
      createdAt: person.createdAt ?? null,
      role: person.role ?? null,
    }),
  )
  return doc
}

/** Pulse: an applicant opened their offer for the first time (offerViewCount went from 0 to 1+). */
export const pulseOfferView: CollectionAfterChangeHook = ({ doc, previousDoc, req }) => {
  const now = Number((doc as { offerViewCount?: number | null }).offerViewCount ?? 0)
  const before = Number((previousDoc as { offerViewCount?: number | null } | undefined)?.offerViewCount ?? 0)
  if (now > 0 && before === 0) {
    const lead = doc as { id: number; firstName?: string; course?: unknown }
    const payload = req.payload
    afterCommit('pulse-offer-view', () => recordOfferView(payload, { id: lead.id, firstName: lead.firstName ?? null, course: lead.course }))
  }
  return doc
}
