/**
 * Tells the public website (Next.js) to refresh pages as soon as a published programme, school or
 * guide changes, instead of waiting for its 5–10 minute cache. The website then pings IndexNow,
 * so Bing (and Copilot) re-crawl the page. See the frontend's docs/SEO.md.
 *
 * Env (both required, otherwise this does nothing):
 *   FRONTEND_REVALIDATE_URL     e.g. https://skillsair.com/api/revalidate
 *   FRONTEND_REVALIDATE_SECRET  same value as the frontend's REVALIDATE_SECRET (24+ chars)
 *
 * Runs after the save's transaction (afterCommit) with a short delay, so the website reads the
 * committed data. A failure is logged and never fails the save.
 */
import { afterCommit } from './after-commit.js'
import { logger } from './logger.js'

const SLUG = /^[a-z0-9-]{1,200}$/

type Doc = Record<string, unknown> | undefined | null

export interface RevalidateConfig {
  url: string
  secret: string
}

export function revalidateConfig(env: NodeJS.ProcessEnv = process.env): RevalidateConfig | null {
  const url = (env.FRONTEND_REVALIDATE_URL || '').trim()
  const secret = (env.FRONTEND_REVALIDATE_SECRET || '').trim()
  if (!/^https?:\/\//.test(url) || secret.length < 24) return null
  return { url, secret }
}

const slugOf = (doc: Doc): string | null => {
  const slug = typeof doc?.slug === 'string' ? doc.slug : ''
  return SLUG.test(slug) ? slug : null
}

/** Published now, or was published before this save (unpublishing must refresh too). */
const isPublic = (doc: Doc, previous: Doc): boolean => doc?.status === 'published' || previous?.status === 'published'

/** Pages that show a programme: its own page plus the old slug's page if the slug changed. */
export function coursePaths(doc: Doc, previous: Doc): string[] {
  if (!isPublic(doc, previous)) return []
  const paths = new Set<string>(['/', '/schools', '/learn-on-your-phone'])
  for (const slug of [slugOf(doc), slugOf(previous)]) if (slug) paths.add(`/programmes/${slug}`)
  return Array.from(paths)
}

export function schoolPaths(doc: Doc, previous: Doc): string[] {
  const paths = new Set<string>(['/', '/schools'])
  for (const slug of [slugOf(doc), slugOf(previous)]) if (slug) paths.add(`/schools/${slug}`)
  return Array.from(paths)
}

export function guidePaths(doc: Doc, previous: Doc): string[] {
  if (!isPublic(doc, previous)) return []
  const paths = new Set<string>(['/guides'])
  for (const slug of [slugOf(doc), slugOf(previous)]) if (slug) paths.add(`/guides/${slug}`)
  return Array.from(paths)
}

export async function requestRevalidate(paths: string[], config = revalidateConfig(), fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!config || !paths.length) return false
  const response = await fetchImpl(config.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths }),
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) {
    logger.warn({ status: response.status, paths }, 'site_revalidate_failed')
    return false
  }
  return true
}

/** afterChange hook factory for a collection. */
export function siteRevalidateHook(pathsFor: (doc: Doc, previous: Doc) => string[]) {
  return ({ doc, previousDoc }: { doc: Doc; previousDoc?: Doc }): void => {
    const config = revalidateConfig()
    if (!config) return
    const paths = pathsFor(doc, previousDoc ?? null)
    if (!paths.length) return
    afterCommit('site-revalidate', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      await requestRevalidate(paths, config)
    })
  }
}

/** afterDelete hook: the page is gone, so refresh it (it will 404) and the lists. */
export function siteRevalidateDeleteHook(pathsFor: (doc: Doc, previous: Doc) => string[]) {
  return ({ doc }: { doc: Doc }): void => {
    const config = revalidateConfig()
    if (!config) return
    const paths = pathsFor(doc, doc)
    if (paths.length) afterCommit('site-revalidate', () => requestRevalidate(paths, config))
  }
}
