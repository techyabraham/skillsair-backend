/**
 * When a learner can choose to start. "Immediately" is always offered. The other choices are
 * dated cohort starts the owner sets in the scholarship window (Studio → Scholarship window →
 * Start dates). With none set, the next January, February and March (the 1st, Lagos time) are
 * offered, skipping any that have already begun.
 *
 * A learner pays when they enrol and the programme opens on the date they chose; the first paid
 * month runs from that date. The server only accepts one of the options returned here.
 */
export interface StartOption {
  /** `now`, or `YYYY-MM` for a dated start. */
  id: string
  label: string
  /** ISO time the programme opens; null for "Immediately". */
  startsAt: string | null
}

export interface ConfiguredStart {
  startsAt?: string | null
  label?: string | null
  enabled?: boolean | null
}

export const IMMEDIATE: StartOption = { id: 'now', label: 'Immediately', startsAt: null }

const LAGOS_OFFSET_MS = 60 * 60 * 1000 // Africa/Lagos is UTC+1 all year
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** Midnight at the start of the given day, Lagos time, as a UTC instant. */
export function lagosMidnight(year: number, monthIndex: number, day = 1): number {
  return Date.UTC(year, monthIndex, day) - LAGOS_OFFSET_MS
}

function lagosParts(ms: number): { year: number; monthIndex: number } {
  const date = new Date(ms + LAGOS_OFFSET_MS)
  return { year: date.getUTCFullYear(), monthIndex: date.getUTCMonth() }
}

function monthId(startsAt: number): string {
  const { year, monthIndex } = lagosParts(startsAt)
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}`
}

function labelFor(startsAt: number): string {
  const { year, monthIndex } = lagosParts(startsAt)
  return `${MONTH_NAMES[monthIndex]} ${year}`
}

/** January, February and March after `now`, whichever have not started yet. */
export function defaultStarts(now: number): number[] {
  const { year, monthIndex } = lagosParts(now)
  const seasonYear = monthIndex >= 9 ? year + 1 : year
  return [0, 1, 2].map((month) => lagosMidnight(seasonYear, month)).filter((start) => start > now)
}

export function startOptions(configured: ConfiguredStart[] | null | undefined, now: number = Date.now()): StartOption[] {
  const rows = (configured ?? []).filter((row) => row.enabled !== false && row.startsAt)
  const dated: Array<{ at: number; label: string }> = rows.length
    ? rows.map((row) => ({ at: Date.parse(String(row.startsAt)), label: row.label?.trim() || '' }))
    : defaultStarts(now).map((at) => ({ at, label: '' }))
  const seen = new Set<string>()
  const options = dated
    .filter((row) => Number.isFinite(row.at) && row.at > now)
    .sort((a, b) => a.at - b.at)
    .flatMap((row) => {
      const id = monthId(row.at)
      if (seen.has(id)) return []
      seen.add(id)
      return [{ id, label: row.label || labelFor(row.at), startsAt: new Date(row.at).toISOString() }]
    })
  return [IMMEDIATE, ...options]
}

/** The option the learner chose, or null if it is not on offer (so a made-up date is refused). */
export function resolveStart(choice: string | null | undefined, options: StartOption[]): StartOption | null {
  return options.find((option) => option.id === (choice || 'now')) ?? null
}
