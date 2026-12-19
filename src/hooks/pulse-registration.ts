import type { CollectionAfterChangeHook } from 'payload'
import { afterCommit } from '../lib/after-commit.js'
import { recordRegistration } from '../lib/pulse.js'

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
