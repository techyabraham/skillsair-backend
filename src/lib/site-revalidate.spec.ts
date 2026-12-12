import { describe, expect, it, vi } from 'vitest'
import { coursePaths, guidePaths, requestRevalidate, revalidateConfig, schoolPaths } from './site-revalidate.js'

describe('site revalidation', () => {
  it('is off unless both settings are present', () => {
    expect(revalidateConfig({} as unknown as NodeJS.ProcessEnv)).toBeNull()
    expect(revalidateConfig({ FRONTEND_REVALIDATE_URL: 'https://skillsair.com/api/revalidate', FRONTEND_REVALIDATE_SECRET: 'short' } as unknown as NodeJS.ProcessEnv)).toBeNull()
    expect(revalidateConfig({ FRONTEND_REVALIDATE_URL: 'https://skillsair.com/api/revalidate', FRONTEND_REVALIDATE_SECRET: 'x'.repeat(32) } as unknown as NodeJS.ProcessEnv)).toEqual({ url: 'https://skillsair.com/api/revalidate', secret: 'x'.repeat(32) })
  })

  it('refreshes a published programme, and both slugs when it is renamed', () => {
    expect(coursePaths({ status: 'draft', slug: 'a' }, null)).toEqual([])
    const paths = coursePaths({ status: 'published', slug: 'data-analysis-new' }, { status: 'published', slug: 'data-analysis' })
    expect(paths).toContain('/programmes/data-analysis-new')
    expect(paths).toContain('/programmes/data-analysis')
    expect(paths).toContain('/schools')
  })

  it('refreshes a guide that was just unpublished', () => {
    expect(guidePaths({ status: 'draft', slug: 'g' }, { status: 'published', slug: 'g' })).toEqual(['/guides', '/guides/g'])
  })

  it('ignores unsafe slugs', () => {
    expect(schoolPaths({ slug: '../etc' }, null)).toEqual(['/', '/schools'])
  })

  it('posts the paths with the secret', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const ok = await requestRevalidate(['/schools'], { url: 'https://skillsair.com/api/revalidate', secret: 's'.repeat(32) }, fetchImpl as unknown as typeof fetch)
    expect(ok).toBe(true)
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${'s'.repeat(32)}`)
    expect(JSON.parse(String(init.body))).toEqual({ paths: ['/schools'] })
  })
})
