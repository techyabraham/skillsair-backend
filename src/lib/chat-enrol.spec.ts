import { beforeEach, describe, expect, it, vi } from 'vitest'

const createTransferCharge = vi.fn()
vi.mock("./paystack.js", () => ({ createTransferCharge: (...args: unknown[]) => createTransferCharge(...args) }))
vi.mock('./offers.js', () => ({
  findPublishedCourseBySlug: async (_p: unknown, slug: string) => (slug === 'data-analysis' ? { id: 5, title: 'Data Analysis', slug } : null),
  buildOffer: async () => ({ scholarshipPlanId: 11 }),
}))
vi.mock('./leads.js', () => ({
  findLeadByEmail: async () => null,
  findLeadByPhone: async () => null,
  normalizePhone: (raw: string) => (raw.startsWith('+') ? raw : null),
  scoreLeadEvent: () => ({}),
}))
vi.mock('./prerequisites.js', () => ({ requirePrerequisites: async () => undefined }))
vi.mock('./course-access.js', () => ({ ownsCourseOutright: () => false, ownsCourseForever: async () => false }))
vi.mock('./subscription-guards.js', () => ({
  findRenewableManualSubscription: async () => null,
  assertNoCurrentSubscription: async () => undefined,
  assertManualRenewalAllowed: () => undefined,
}))
vi.mock('./subscription-checkout.js', () => ({
  prepareSubscriptionCheckout: async () => ({ charge: { price: 3000, vat: 0, fee: 148, total: 3148 }, startsAt: null, reservation: null, metadata: { price: 3000, startOption: 'now' } }),
  rollbackCheckout: async () => undefined,
}))
vi.mock('./coupons.js', () => ({ attachOrder: async () => undefined }))

const { startChatEnrolment } = await import('./chat-enrol.js')

function fakePayload(existingUser: Record<string, unknown> | null) {
  const created: Array<{ collection: string; data: Record<string, unknown> }> = []
  const updated: Array<{ collection: string; id: unknown; data: Record<string, unknown> }> = []
  const payload = {
    find: vi.fn(async ({ collection }: { collection: string }) => ({ docs: collection === 'users' && existingUser ? [existingUser] : [] })),
    findByID: vi.fn(async () => ({ id: 11, price: 3000, kind: 'scholarship', scholarshipTier: 'current', name: 'Data Analysis monthly' })),
    create: vi.fn(async ({ collection, data }: { collection: string; data: Record<string, unknown> }) => {
      created.push({ collection, data })
      return { id: collection === 'users' ? 42 : 900, email: data.email, firstName: data.firstName }
    }),
    update: vi.fn(async ({ collection, id, data }: { collection: string; id: unknown; data: Record<string, unknown> }) => {
      updated.push({ collection, id, data })
      return {}
    }),
  }
  return { payload: payload as never, created, updated }
}

const INPUT = { firstName: 'Tobi', lastName: 'Ade', email: 'Tobi@Example.com', phone: '+2348031234567', programme: 'data-analysis', conversationRef: '1:99' }
const CHARGE = { data: { reference: '', status: 'pending_bank_transfer', account_name: 'PAYSTACK CHECKOUT', account_number: '1231084927', bank: { name: 'Wema Bank' }, account_expires_at: '2026-12-13T16:00:00Z' } }

const echoReference = async (req?: { reference?: string }) => ({ data: { ...CHARGE.data, reference: req?.reference ?? '' } })

describe('startChatEnrolment', () => {
  beforeEach(() => {
    createTransferCharge.mockReset()
  })

  it('creates the account and a pending bank-transfer order, then returns the account number', async () => {
    const { payload, created } = fakePayload(null)
    createTransferCharge.mockImplementation(echoReference)
    const result = await startChatEnrolment(payload, INPUT, Date.parse('2026-12-13T08:00:00Z'))

    const user = created.find((row) => row.collection === 'users')!
    expect(user.data.email).toBe('tobi@example.com')
    expect(user.data.role).toBe('student')
    const order = created.find((row) => row.collection === 'orders')!
    expect(order.data).toMatchObject({ user: 42, course: 5, plan: 11, amount: 3148, status: 'pending', type: 'subscription' })
    expect(order.data.metadata).toMatchObject({ billing: 'manual', paymentMethod: 'bank_transfer', channel: 'support_chat', supportConversation: '1:99' })
    expect(created.some((row) => row.collection === 'leads')).toBe(true)

    const [request] = createTransferCharge.mock.calls[0] as [{ amount: number; email: string; reference: string; bank_transfer: { account_expires_at: string } }]
    expect(request.amount).toBe(314800)
    expect(request.reference).toBe(order.data.reference)
    expect(request.bank_transfer.account_expires_at).toBe('2026-12-13T14:00:00.000Z')
    expect(result).toMatchObject({ accountNumber: '1231084927', bankName: 'Wema Bank', amountNaira: 3148, newAccount: true, userId: 42, accountEmail: 'to****@example.com' })
  })

  it('uses an existing account without changing it', async () => {
    const { payload, created } = fakePayload({ id: 7, email: 'tobi@example.com', firstName: 'Tobi' })
    createTransferCharge.mockImplementation(echoReference)
    const result = await startChatEnrolment(payload, INPUT)
    expect(created.some((row) => row.collection === 'users')).toBe(false)
    expect(result).toMatchObject({ newAccount: false, userId: 7 })
  })

  it('stores the reference Paystack used if it differs', async () => {
    const { payload, updated } = fakePayload({ id: 7, email: 'tobi@example.com', firstName: 'Tobi' })
    createTransferCharge.mockResolvedValue({ data: { ...CHARGE.data, reference: 'paystack-ref-1' } })
    const result = await startChatEnrolment(payload, INPUT)
    expect(result.reference).toBe('paystack-ref-1')
    expect(updated).toContainEqual(expect.objectContaining({ collection: 'orders', id: 900, data: { reference: 'paystack-ref-1' } }))
  })

  it('closes the order when Paystack gives no account number', async () => {
    const { payload, updated } = fakePayload({ id: 7, email: 'tobi@example.com', firstName: 'Tobi' })
    createTransferCharge.mockRejectedValue(new Error('Pay with Transfer is not enabled'))
    await expect(startChatEnrolment(payload, INPUT)).rejects.toThrow()
    expect(updated).toContainEqual(expect.objectContaining({ collection: 'orders', id: 900, data: { status: 'failed' } }))
  })

  it('refuses an unknown programme', async () => {
    const { payload } = fakePayload(null)
    await expect(startChatEnrolment(payload, { ...INPUT, programme: 'nope' })).rejects.toThrow('unknown_programme')
  })
})
