import { describe, expect, it } from 'vitest'
import { GUIDES, markdownToLexical } from './seed-guides.js'

describe('seed guides', () => {
  it('fit search-result limits and have unique slugs', () => {
    expect(new Set(GUIDES.map((guide) => guide.slug)).size).toBe(GUIDES.length)
    for (const guide of GUIDES) {
      expect(guide.slug).toMatch(/^[a-z0-9-]+$/)
      expect(guide.title.length, guide.slug).toBeLessThanOrEqual(60)
      expect(guide.excerpt.length, guide.slug).toBeGreaterThanOrEqual(120)
      expect(guide.excerpt.length, guide.slug).toBeLessThanOrEqual(155)
      expect(guide.body, guide.slug).not.toMatch(/\{\{|TODO|lorem/i)
    }
  })

  it('give every guide at least three H2 sections and internal links', () => {
    for (const guide of GUIDES) {
      const root = markdownToLexical(guide.body).root as { children: Array<{ type: string; tag?: string }> }
      expect(root.children.filter((node) => node.type === 'heading' && node.tag === 'h2').length, guide.slug).toBeGreaterThanOrEqual(3)
      expect(guide.body, guide.slug).toMatch(/\]\(\//)
    }
  })

  it('converts markdown blocks, links and bold text', () => {
    const { root } = markdownToLexical('## Title\n\nSee [the quiz](/quiz) **now**.\n\n- one\n- two\n\n1. a\n2. b') as { root: { children: Array<Record<string, unknown>> } }
    expect(root.children.map((node) => node.type)).toEqual(['heading', 'paragraph', 'list', 'list'])
    const paragraph = (root.children[1]?.children ?? []) as Array<Record<string, unknown>>
    expect(paragraph.find((node) => node.type === 'link')).toMatchObject({ fields: { url: '/quiz' } })
    expect(paragraph.find((node) => node.format === 1)).toMatchObject({ text: 'now' })
    expect(root.children[3]).toMatchObject({ listType: 'number', tag: 'ol' })
  })
})
