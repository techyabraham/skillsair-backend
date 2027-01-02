import type { Endpoint } from 'payload'
import { requireAuth } from '../../middleware/authenticate.js'
import { asyncHandler, getParam } from '../../middleware/validate.js'
import { AppError } from '../../types/index.js'
import { isValidPayloadId } from '../../utils/sanitize.js'
import { isAllAccessUser } from '../../lib/all-access.js'
import { generateCertificatePdf } from '../../lib/pdf-certificate.js'

/**
 * GET /api/courses/:id/certificate-preview: the all-access test account's look at a programme's
 * certificate (docs/ALL-ACCESS.md). Drawn on the fly and never stored or recorded: its code is
 * TEST-PREVIEW, which the public certificate check doesn't know. Anyone else gets a 403.
 */
export const courseCertificatePreviewEndpoint: Endpoint = {
  path: '/:id/certificate-preview',
  method: 'get',
  handler: asyncHandler(async (req) => {
    const user = await requireAuth(req)
    if (!(await isAllAccessUser(req.payload, user.id))) throw new AppError('INSUFFICIENT_PERMISSION', 'Certificate previews are for the test account only.')
    const id = getParam(req, 'id')
    if (!isValidPayloadId(id)) throw new AppError('VALIDATION_ERROR', 'Invalid course id')
    const course = (await req.payload.findByID({ collection: 'courses', id, depth: 0, overrideAccess: true }).catch(() => null)) as { title?: string; slug?: string } | null
    if (!course?.title) throw new AppError('NOT_FOUND', 'Programme not found')
    const me = user as unknown as { firstName?: string; lastName?: string }
    const code = 'TEST-PREVIEW'
    const pdf = await generateCertificatePdf({
      studentFullName: [me.firstName, me.lastName].filter(Boolean).join(' ') || 'Test Account',
      courseTitle: course.title,
      instructorName: 'SkillsAir',
      completionDate: new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' }),
      certificateCode: code,
      verificationUrl: `${process.env.FRONTEND_URL ?? 'https://skillsair.com'}/certificates/verify/${code}`,
      resultLabel: 'Passed (test preview)',
    })
    return new Response(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="certificate-preview-${course.slug ?? id}.pdf"`,
        'Cache-Control': 'private, no-store',
      },
    })
  }),
}
