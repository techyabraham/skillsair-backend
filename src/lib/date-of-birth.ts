/**
 * Date of birth from the Apply form: a calendar date kept as YYYY-MM-DD text.
 * It is collected for reporting and support only. It never decides who qualifies.
 */

/** Ages outside this range are almost always typos (a wrong year), not real applicants. */
export const DOB_MIN_AGE = 10
export const DOB_MAX_AGE = 100

const PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** Age in whole years on `today` (Africa/Lagos calendar date by default). */
export function ageOn(dateOfBirth: string, today: Date = new Date()): number | null {
  const match = PATTERN.exec(dateOfBirth)
  if (!match) return null
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  const lagos = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(today).split('-').map(Number)
  const [ty, tm, td] = [lagos[0]!, lagos[1]!, lagos[2]!]
  let age = ty - year
  if (tm < month || (tm === month && td < day)) age -= 1
  return age
}

/** A real date that gives an age between DOB_MIN_AGE and DOB_MAX_AGE. */
export function isDateOfBirth(value: string, today: Date = new Date()): boolean {
  const age = ageOn(value, today)
  return age !== null && age >= DOB_MIN_AGE && age <= DOB_MAX_AGE
}
