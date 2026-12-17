import { beforeEach, describe, expect, it, vi } from 'vitest'

const verifyTransaction = vi.fn()
const fulfillOrder = vi.fn()
vi.mock('./paystack.js', () => ({ verifyTransaction: (ref: string) => verifyTransaction(ref) }))
vi.mock('./order-fulfillment.js', () => ({ fulfillOrder: (_p: unknown, id: number) => fulfillOrder(id) }))

const { confirmPayment } = await import('./payment-confirm.js')

function fakePayload(order: Record<string, unknown> | null) {
  const update = vi.fn()
  const payload = {
    find: vi.fn().mockResolvedValue({ docs: order ? [order] : [] }),
    update,
  }
  return { payload: payload as never, update }
}

const REF = 'SAS-subscription-9-1790000000000'

describe('confirmPayment', () => {
  beforeEach(() => {
    verifyTransaction.mockReset()
    fulfillOrder.mockReset()
  })

  it('enrols a pending order that Paystack shows as paid with the same amount', async () => {
    const { payload, update } = fakePayload({ id: 1, status: 'pending', amount: 3148, currency: 'NGN' })
    verifyTransaction.mockResolvedValue({ data: { status: 'success', reference: REF, amount: 314800, currency: 'NGN', id: 77, paid_at: '2026-12-13T08:00:00Z' } })
    expect(await confirmPayment(payload, REF)).toEqual({ outcome: 'fulfilled_now', gatewayStatus: 'success' })
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'success', paystackTransactionId: '77' }) }))
    expect(fulfillOrder).toHaveBeenCalledWith(1)
  })

  it('refuses when the amount does not match', async () => {
    const { payload, update } = fakePayload({ id: 1, status: 'pending', amount: 3148, currency: 'NGN' })
    verifyTransaction.mockResolvedValue({ data: { status: 'success', reference: REF, amount: 100, currency: 'NGN', id: 77 } })
    expect((await confirmPayment(payload, REF)).outcome).toBe('mismatch')
    expect(update).not.toHaveBeenCalled()
    expect(fulfillOrder).not.toHaveBeenCalled()
  })

  it('does nothing for an unpaid order', async () => {
    const { payload } = fakePayload({ id: 1, status: 'pending', amount: 3148, currency: 'NGN' })
    verifyTransaction.mockResolvedValue({ data: { status: 'abandoned' } })
    expect(await confirmPayment(payload, REF)).toEqual({ outcome: 'not_paid', gatewayStatus: 'abandoned' })
    expect(fulfillOrder).not.toHaveBeenCalled()
  })

  it('finishes enrolment for a paid order that was never fulfilled, without asking Paystack', async () => {
    const { payload } = fakePayload({ id: 2, status: 'success', amount: 3148, currency: 'NGN', fulfilledAt: null })
    expect((await confirmPayment(payload, REF)).outcome).toBe('fulfilled_now')
    expect(verifyTransaction).not.toHaveBeenCalled()
    expect(fulfillOrder).toHaveBeenCalledWith(2)
  })

  it('reports an already active order and an unknown reference', async () => {
    expect((await confirmPayment(fakePayload({ id: 3, status: 'success', amount: 1, currency: 'NGN', fulfilledAt: '2026-12-01' }).payload, REF)).outcome).toBe('already_active')
    expect((await confirmPayment(fakePayload(null).payload, REF)).outcome).toBe('not_found')
  })
})
