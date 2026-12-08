/**
 * Staging safety switch. When EMAIL_REDIRECT_TO is set (staging only, never production), every
 * email this backend sends goes to that one inbox instead of the real recipient, whichever provider
 * sends it. The intended recipients are kept in the subject so you can still see who it was for.
 *
 * Staging runs on a scrubbed copy of production, but this makes sure that even an address the
 * scrub missed, or one typed in by hand, never receives a staging email.
 */
export function emailRedirectTarget(): string | null {
  const target = process.env.EMAIL_REDIRECT_TO?.trim()
  return target ? target : null
}

export function redirectSubject(subject: string, intended: string[]): string {
  const who = intended.filter(Boolean).join(', ') || 'unknown recipient'
  return `[STAGING → ${who}] ${subject}`
}
