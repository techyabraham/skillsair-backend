import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Payload } from 'payload'
import { createTestUser, describeWithDb, getTestPayload, truncate } from '../test/payload-harness.js'
import { resetFakeRedis } from '../test/fake-redis.js'
import { cameFromData, describeVisit, legacyLeadCameFrom } from './came-from.js'
import { getSources } from './pulse-sources.js'

vi.mock('./resend.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./resend.js')>()), sendEmail: vi.fn().mockResolvedValue('test-email') }))
vi.mock('./work-queue.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./work-queue.js')>()), enqueue: vi.fn().mockResolvedValue('task') }))

const AD = 'https://skillsair.com/?utm_source=facebook&utm_medium=paid&utm_campaign=jan-scholarship&utm_content=data-video-2&fbclid=IwAR1'

describe('describing a visit', () => {
  it('names the source from tracking tags, click ids or the site before', () => {
    expect(describeVisit({ url: AD })).toEqual({ from: 'Facebook · paid', campaign: 'jan-scholarship', ad: 'data-video-2' })
    expect(describeVisit({ url: 'https://skillsair.com/?utm_source=ig&utm_medium=story' }).from).toBe('Instagram · story')
    expect(describeVisit({ url: 'https://skillsair.com/?fbclid=abc' }).from).toBe('Facebook')
    expect(describeVisit({ url: 'https://skillsair.com/programmes/data?gclid=x' }).from).toBe('Google · paid')
    expect(describeVisit({ url: 'https://skillsair.com/', referrer: 'https://www.google.com/' }).from).toBe('Google · search')
    expect(describeVisit({ url: 'https://skillsair.com/', referrer: 'https://l.facebook.com/' }).from).toBe('Facebook')
    expect(describeVisit({ url: 'https://skillsair.com/', referrer: 'https://chatgpt.com/' }).from).toBe('ChatGPT')
    expect(describeVisit({ url: 'https://skillsair.com/', referrer: 'https://nairaland.com/topic' }).from).toBe('nairaland.com')
    expect(describeVisit({ url: 'https://skillsair.com/' }).from).toBe('Direct')
    expect(describeVisit({ url: 'https://skillsair.com/', referrer: 'https://skillsair.com/apply' }).from).toBe('Direct')
  })

  it('keeps full web links only, and the first visit doubles as the latest when there is no other', () => {
    const data = cameFromData({ first: { url: AD, at: '2026-12-20T10:00:00.000Z' } })
    expect(data).toMatchObject({ cameFrom: 'Facebook · paid', firstLink: AD, firstVisitAt: '2026-12-20T10:00:00.000Z', latestFrom: 'Facebook · paid', latestLink: AD })
    expect(cameFromData({ first: { url: 'javascript:alert(1)', referrer: 'https://google.com/' } })).toMatchObject({ cameFrom: 'Google · search', firstLink: null })
  })

  it('describes older applicant records and puts their tags back on the link', () => {
    expect(legacyLeadCameFrom({ utm: { source: 'facebook', medium: 'cpc', campaign: 'dec' }, landingPath: '/programmes/data' })).toMatchObject({
      cameFrom: 'Facebook · paid', cameFromCampaign: 'dec', firstLink: 'https://skillsair.com/programmes/data?utm_source=facebook&utm_medium=cpc&utm_campaign=dec',
    })
    expect(legacyLeadCameFrom({ landingPath: 'whatsapp' }).cameFrom).toBe('WhatsApp chat')
    expect(legacyLeadCameFrom({})).toEqual({})
  })
})

describeWithDb('where they came from, through to enrolment', () => {
  let payload: Payload
  let courseId: number
  let serial = 0

  beforeAll(async () => { payload = await getTestPayload() })
  beforeEach(async () => {
    await truncate(payload, ['enrollments', 'orders', 'leads', 'courses', 'users'])
    resetFakeRedis()
    const course = await payload.create({ collection: 'courses', data: { title: 'Data Analysis', slug: `data-${++serial}`, status: 'published', price: 100000 } as never, overrideAccess: true, context: { skipCache: true } })
    courseId = Number(course.id)
  })

  it('an account, order and enrolment carry the applicant’s visits, and Pulse lists them all', async () => {
    const email = `ada${++serial}@example.com`
    await payload.create({
      collection: 'leads',
      data: {
        firstName: 'Ada', email, phone: '+2348030000000', source: 'apply', status: 'new', course: courseId,
        ...cameFromData({ first: { url: AD, at: '2026-12-20T10:00:00.000Z' }, last: { url: 'https://skillsair.com/apply?utm_source=whatsapp&utm_campaign=broadcast', at: '2026-12-22T09:00:00.000Z' } }),
      } as never,
      overrideAccess: true,
    })
    const user = await createTestUser(payload, { email })
    const account = (await payload.findByID({ collection: 'users', id: user.id, depth: 0, overrideAccess: true })) as unknown as Record<string, unknown>
    expect(account).toMatchObject({ cameFrom: 'Facebook · paid', cameFromCampaign: 'jan-scholarship', firstLink: AD, latestFrom: 'WhatsApp', latestCampaign: 'broadcast' })

    const order = await payload.create({ collection: 'orders', data: { user: user.id, type: 'course', course: courseId, amount: 50000, currency: 'NGN', reference: `ref-${serial}`, status: 'success', paidAt: new Date().toISOString() } as never, overrideAccess: true })
    expect((order as unknown as Record<string, unknown>).cameFrom).toBe('Facebook · paid')
    const enrolment = await payload.create({ collection: 'enrollments', data: { student: user.id, course: courseId, status: 'active', orderId: `ref-${serial}` } as never, overrideAccess: true })
    expect(enrolment as unknown as Record<string, unknown>).toMatchObject({ cameFrom: 'Facebook · paid', cameFromAd: 'data-video-2', latestFrom: 'WhatsApp' })

    const result = await getSources(payload, { period: 'all', kind: 'all' })
    expect(result.rows.map((r) => r.kind).sort()).toEqual(['account', 'applicant', 'enrolment'])
    const paid = result.rows.find((r) => r.kind === 'enrolment')!
    expect(paid).toMatchObject({ from: 'Facebook · paid', campaign: 'jan-scholarship', ad: 'data-video-2', firstLink: AD, detail: 'Data Analysis', amount: 50000, email })
    expect(result.totals).toEqual([{ from: 'Facebook · paid', applicant: 1, account: 1, enrolment: 1 }])
    expect(result.campaigns[0]).toMatchObject({ campaign: 'jan-scholarship', ad: 'data-video-2', enrolment: 1 })

    const onlyEnrolments = await getSources(payload, { period: 'today', kind: 'enrolment' })
    expect(onlyEnrolments.rows).toHaveLength(1)
  })

  it('a checkout’s own visits win over the account’s, and an account with nothing recorded says so', async () => {
    const user = await createTestUser(payload)
    const order = await payload.create({
      collection: 'orders',
      data: { user: user.id, type: 'course', course: courseId, amount: 50000, currency: 'NGN', reference: `ref-${++serial}`, status: 'pending', ...cameFromData({ first: { url: 'https://skillsair.com/', referrer: 'https://www.google.com/' } }) } as never,
      overrideAccess: true,
    })
    expect((order as unknown as Record<string, unknown>).cameFrom).toBe('Google · search')
    const result = await getSources(payload, { period: 'all', kind: 'account' })
    expect(result.rows[0]).toMatchObject({ kind: 'account', from: 'Not recorded' })
  })
})
