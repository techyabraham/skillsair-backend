import { paystackFee } from './billing.js'

/**
 * What a learner is charged for an enrolment: the plan price, plus 7.5% VAT, plus Paystack's
 * fee on that VAT-inclusive amount (passed on so SkillsAir still receives price + VAT in full).
 *
 *   price (plan)  →  net = price + VAT  →  total = net + Paystack fee on net
 *
 * Everything is worked out in kobo so VAT such as ₦187.50 (7.5% of ₦2,500) never drifts.
 * Only the server ever decides what is charged; the site's copy of these numbers is display only.
 *
 * Grandfathered plans (the ₦2,000 "legacy" Access Scholarship) pass `vat: false`, which gives
 * exactly the amount they have always paid (₦2,000 + ₦31 Paystack fee = ₦2,031).
 */
export const DEFAULT_VAT_RATE = 0.075

/** VAT rate from VAT_RATE (a fraction, e.g. 0.075; 0 switches VAT off). Anything invalid falls back to 7.5%. */
export function vatRate(): number {
  const raw = process.env.VAT_RATE
  if (raw === undefined || raw.trim() === '') return DEFAULT_VAT_RATE
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 && value <= 0.5 ? value : DEFAULT_VAT_RATE
}

export interface Charge {
  /** The plan or programme price, before VAT and Paystack's fee. */
  price: number
  /** VAT in naira (may have kobo, e.g. 187.5). 0 when VAT does not apply. */
  vat: number
  /** The rate used, e.g. 0.075; 0 when VAT does not apply. */
  vatRate: number
  /** Paystack's fee passed on to the learner, in naira. */
  fee: number
  /** What Paystack charges, in naira (a whole number except where Paystack's fee cap applies). */
  total: number
  /** `total` in kobo, exactly as sent to Paystack. */
  totalKobo: number
}

const toKobo = (naira: number) => Math.round(naira * 100)

export function vatOn(price: number, rate: number = vatRate()): number {
  if (!(price > 0) || !(rate > 0)) return 0
  return Math.round(toKobo(price) * rate) / 100
}

export function chargeFor(price: number, options: { vat: boolean; rate?: number }): Charge {
  if (!(price > 0)) return { price: 0, vat: 0, vatRate: 0, fee: 0, total: 0, totalKobo: 0 }
  const rate = options.vat ? (options.rate ?? vatRate()) : 0
  const vat = vatOn(price, rate)
  const netKobo = toKobo(price) + toKobo(vat)
  const net = netKobo / 100
  const feeKobo = toKobo(paystackFee(net))
  const totalKobo = netKobo + feeKobo
  return { price, vat, vatRate: rate, fee: feeKobo / 100, total: totalKobo / 100, totalKobo }
}
