import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Payload, PayloadRequest } from 'payload'
import { createTestUser, describeWithDb, getTestPayload, truncate } from '../test/payload-harness.js'
import { resetFakeRedis } from '../test/fake-redis.js'
import { allAccessEmails, isAllAccessEmail, resetAllAccessCache } from './all-access.js'

const auth = vi.hoisted(() => ({ userId: 0, email: '' }))
vi.mock('../middleware/authenticate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../middleware/authenticate.js')>()),
  requireAuth: vi.fn(async () => ({ id: auth.userId, email: auth.email, role: 'student', firstName: 'Test', lastName: 'Account' })),
}))

const { requireCourseAccess } = await import('./course-access.js')
const { courseAssessments, startAttempt } = await import('./assessment-service.js')
const { progressEndpoint } = await import('../endpoints/courses/progress.js')
const { completeEndpoint } = await import('../endpoints/courses/complete.js')
const { courseCertificatePreviewEndpoint } = await import('../endpoints/courses/certificate-preview.js')

const TESTER = 'abainfotech1@gmail.com'

describe('which account is all-access', () => {
  afterEach(() => { delete process.env.ALL_ACCESS_EMAILS })
  it('is the owner’s test address by default, in any case, and can be changed by setting', () => {
    expect(isAllAccessEmail('AbaInfoTech1@gmail.com ')).toBe(true)
    expect(isAllAccessEmail('someone@gmail.com')).toBe(false)
    process.env.ALL_ACCESS_EMAILS = 'a@x.com, b@x.com'
    expect([...allAccessEmails()]).toEqual(['a@x.com', 'b@x.com'])
    expect(isAllAccessEmail(TESTER)).toBe(false)
    process.env.ALL_ACCESS_EMAILS = ''
    expect(allAccessEmails().size).toBe(0)
  })
})

describeWithDb('the all-access test account', () => {
  let payload: Payload
  let courseId: number
  let lessonId: number
  let examId: number
  let serial = 0
  let tester = 0
  let learner = 0

  const call = async (endpoint: { handler: (req: PayloadRequest) => Promise<Response> | Response }, userId: number, email: string, params: Record<string, string>, body: Record<string, unknown> = {}) => {
    auth.userId = userId
    auth.email = email
    const req = { payload, routeParams: params, json: async () => body, headers: new Headers() } as unknown as PayloadRequest
    const response = await endpoint.handler(req)
    const type = response.headers.get('content-type') ?? ''
    return { status: response.status, type, body: type.includes('json') ? ((await response.json()) as Record<string, unknown>) : null }
  }

  beforeAll(async () => { payload = await getTestPayload() })
  beforeEach(async () => {
    await truncate(payload, ['quiz_attempts', 'quizzes', 'lesson_progress', 'lessons', 'sections', 'enrollments', 'subscriptions', 'courses', 'users'])
    resetFakeRedis()
    resetAllAccessCache()
    courseId = Number((await payload.create({ collection: 'courses', data: { title: 'Data Analysis', slug: `data-${++serial}`, status: 'published', price: 50000 } as never, overrideAccess: true, context: { skipCache: true } })).id)
    const section = await payload.create({ collection: 'sections', data: { title: 'Chapter 1', order: 1, course: courseId } as never, overrideAccess: true })
    lessonId = Number((await payload.create({ collection: 'lessons', data: { title: 'Sorting', order: 1, section: section.id, isPublished: true, duration: 600 } as never, overrideAccess: true })).id)
    examId = Number((await payload.create({ collection: 'quizzes', data: { title: 'Final exam', course: courseId, kind: 'final_exam', isPublished: true } as never, overrideAccess: true })).id)
    tester = (await createTestUser(payload, { email: TESTER })).id
    learner = (await createTestUser(payload, { email: `learner${serial}@example.com` })).id
  })

  it('opens every programme without an enrolment; other learners still need one', async () => {
    await expect(requireCourseAccess(payload, tester, courseId)).resolves.toBeUndefined()
    await expect(requireCourseAccess(payload, learner, courseId)).rejects.toThrow('You are not enrolled in this course')
  })

  it('marks a lesson done without watching it, with nothing enrolled; a learner still has to watch', async () => {
    const done = await call(progressEndpoint, tester, TESTER, { courseId: String(courseId), lessonId: String(lessonId) }, { isCompleted: true, watchedSeconds: 0 })
    expect(done.status).toBe(200)
    const progress = (await payload.find({ collection: 'lesson-progress', where: { student: { equals: tester } }, depth: 0, overrideAccess: true })).docs[0]
    expect(progress?.isCompleted).toBe(true)

    await payload.create({ collection: 'enrollments', data: { student: learner, course: courseId, status: 'active', orderId: `pay-${serial}` }, overrideAccess: true })
    const refused = await call(progressEndpoint, learner, `learner${serial}@example.com`, { courseId: String(courseId), lessonId: String(lessonId) }, { isCompleted: true, watchedSeconds: 0 })
    expect(refused.status).toBeGreaterThanOrEqual(400)
  })

  it('“finishes” a programme without saving anything, so no completion, emails or certificate follow', async () => {
    const done = await call(completeEndpoint, tester, TESTER, { courseId: String(courseId) })
    expect(done.status).toBe(200)
    expect((done.body as { data: { status: string } }).data.status).toBe('completed')
    expect((await payload.find({ collection: 'enrollments', where: { student: { equals: tester } }, overrideAccess: true })).totalDocs).toBe(0)
    expect((await payload.find({ collection: 'certificates', where: { student: { equals: tester } }, overrideAccess: true })).totalDocs).toBe(0)
  })

  it('sees the final exam open without finishing or paying; a learner still sees it locked', async () => {
    const mine = await courseAssessments(payload, tester, courseId)
    expect(mine).toMatchObject({ allAccess: true })
    expect(mine.quizzes.find((quiz) => quiz.id === examId)?.locked).toBeNull()
    await expect(startAttempt(payload, tester, examId)).rejects.toThrow('no questions')

    await payload.create({ collection: 'enrollments', data: { student: learner, course: courseId, status: 'active', orderId: `pay-${serial}` }, overrideAccess: true })
    const theirs = await courseAssessments(payload, learner, courseId)
    expect(theirs).not.toHaveProperty('allAccess')
    expect(theirs.quizzes.find((quiz) => quiz.id === examId)?.locked).toBe('finish_programme')
    await expect(startAttempt(payload, learner, examId)).rejects.toThrow('Finish every lesson')
  })

  it('previews a certificate as a PDF that is never stored; anyone else is refused', async () => {
    const preview = await call(courseCertificatePreviewEndpoint, tester, TESTER, { id: String(courseId) })
    expect(preview.status).toBe(200)
    expect(preview.type).toBe('application/pdf')
    expect((await payload.find({ collection: 'certificates', overrideAccess: true })).totalDocs).toBe(0)
    const refused = await call(courseCertificatePreviewEndpoint, learner, `learner${serial}@example.com`, { id: String(courseId) })
    expect(refused.status).toBe(403)
  })

  it('shows as all-access on its own account only, and the flag can’t be set through the API', async () => {
    const me = (await payload.findByID({ collection: 'users', id: tester, depth: 0, overrideAccess: true })) as unknown as { allAccess?: boolean }
    const them = (await payload.findByID({ collection: 'users', id: learner, depth: 0, overrideAccess: true })) as unknown as { allAccess?: boolean }
    expect(me.allAccess).toBe(true)
    expect(them.allAccess).toBe(false)
    await payload.update({ collection: 'users', id: learner, data: { allAccess: true } as never, overrideAccess: false, user: { id: learner, collection: 'users', role: 'student' } as never }).catch(() => null)
    resetAllAccessCache()
    await expect(requireCourseAccess(payload, learner, courseId)).rejects.toThrow('not enrolled')
  })
})
