'use client'

/**
 * "Copy where they came from" above the Applicants, Accounts, Orders and Enrolments lists
 * (docs/SOURCES.md). Copies every record matching the list's current filters (up to 2,000) as
 * tab-separated rows, which paste into Google Sheets or Excel as columns, or downloads a CSV.
 */
import React, { useState } from 'react'
import { Check, Copy, Download } from 'lucide-react'

type Slug = 'leads' | 'users' | 'orders' | 'enrollments'
type Doc = Record<string, unknown>

const HEADERS = ['Name', 'Email', 'Record', 'Date', 'Came from', 'Campaign', 'Ad / post', 'First link', 'Site before', 'First visit', 'Latest from', 'Latest campaign', 'Latest ad / post', 'Latest link', 'Latest visit']

function str(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

function person(doc: unknown): { name: string; email: string } {
  if (!doc || typeof doc !== 'object') return { name: '', email: '' }
  const d = doc as Doc
  return { name: [str(d.firstName), str(d.lastName)].filter(Boolean).join(' '), email: str(d.email) }
}

function title(doc: unknown): string {
  return doc && typeof doc === 'object' ? str((doc as Doc).title) : ''
}

function rowFor(slug: Slug, doc: Doc): string[] {
  let who = { name: '', email: '' }
  let record = ''
  let date = ''
  if (slug === 'leads') {
    who = { name: str(doc.firstName), email: str(doc.email) }
    record = `Applicant (${str(doc.source) || 'apply'})${title(doc.course) ? ` · ${title(doc.course)}` : ''}`
    date = str(doc.createdAt)
  } else if (slug === 'users') {
    who = person(doc)
    record = 'Account'
    date = str(doc.createdAt)
  } else if (slug === 'orders') {
    who = person(doc.user)
    record = `Order ${str(doc.reference)} · ${str(doc.status)} · ₦${str(doc.amount)}`
    date = str(doc.paidAt) || str(doc.createdAt)
  } else {
    who = person(doc.student)
    record = `Enrolment${title(doc.course) ? ` · ${title(doc.course)}` : ''}`
    date = str(doc.enrolledAt) || str(doc.createdAt)
  }
  return [
    who.name, who.email, record, date,
    str(doc.cameFrom) || 'Not recorded', str(doc.cameFromCampaign), str(doc.cameFromAd), str(doc.firstLink), str(doc.firstReferrer), str(doc.firstVisitAt),
    str(doc.latestFrom), str(doc.latestCampaign), str(doc.latestAd), str(doc.latestLink), str(doc.latestVisitAt),
  ]
}

const tsvCell = (value: string) => value.replace(/[\t\r\n]+/g, ' ')
const csvCell = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value)

async function load(slug: Slug): Promise<string[][]> {
  const current = new URLSearchParams(window.location.search)
  const query = new URLSearchParams()
  for (const [key, value] of current) {
    if (key.startsWith('where') || key === 'sort') query.append(key, value)
  }
  query.set('limit', '2000')
  query.set('depth', '1')
  const res = await fetch(`/api/${slug}?${query.toString()}`, { credentials: 'include' })
  if (!res.ok) throw new Error(String(res.status))
  const body = (await res.json()) as { docs?: Doc[] }
  return (body.docs ?? []).map((doc) => rowFor(slug, doc))
}

export function CopySources({ collectionSlug }: { collectionSlug?: string }) {
  const slug = (collectionSlug ?? 'leads') as Slug
  const [state, setState] = useState<'idle' | 'busy' | 'copied' | 'error'>('idle')
  const [count, setCount] = useState(0)

  async function copy() {
    setState('busy')
    try {
      const rows = await load(slug)
      const text = [HEADERS, ...rows].map((row) => row.map(tsvCell).join('\t')).join('\n')
      await navigator.clipboard.writeText(text)
      setCount(rows.length)
      setState('copied')
      window.setTimeout(() => setState('idle'), 4000)
    } catch {
      setState('error')
    }
  }

  async function download() {
    setState('busy')
    try {
      const rows = await load(slug)
      const csv = [HEADERS, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')
      const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `skillsair-${slug}-came-from-${new Date().toISOString().slice(0, 10)}.csv`
      a.click()
      URL.revokeObjectURL(url)
      setCount(rows.length)
      setState('idle')
    } catch {
      setState('error')
    }
  }

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: '0 0 12px' }}>
      <button type="button" className="btn btn--style-secondary btn--size-small" onClick={copy} disabled={state === 'busy'} style={{ margin: 0, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
        {state === 'copied' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
        {state === 'busy' ? 'Getting rows…' : state === 'copied' ? `Copied ${count} rows` : 'Copy where they came from'}
      </button>
      <button type="button" className="btn btn--style-secondary btn--size-small" onClick={download} disabled={state === 'busy'} style={{ margin: 0, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
        <Download size={14} aria-hidden /> CSV
      </button>
      <span className="sa-muted" style={{ fontSize: 12 }} role="status">
        {state === 'error' ? 'Couldn’t get the rows. Try again.' : state === 'copied' ? 'Paste into Google Sheets or Excel: each detail lands in its own column.' : 'Every row matching the filters above (up to 2,000), with name, email, source, campaign, ad and links.'}
      </span>
    </div>
  )
}
