export interface PaystackInitializeRequest {
  amount: number
  email: string
  reference: string
  callback_url: string
  metadata: Record<string, unknown>
  currency?: string
  plan?: string
  channels?: string[]
}

export interface PaystackInitializeData {
  authorization_url: string
  access_code: string
  reference: string
}

export interface PaystackInitializeResponse {
  status: boolean
  message: string
  data: PaystackInitializeData
}

export interface PaystackVerifyCustomer {
  id: number
  email: string
  customer_code: string
}

export interface PaystackAuthorization {
  authorization_code: string
  channel?: string
  reusable?: boolean
  last4?: string
}

export interface PaystackVerifyData {
  id: number
  domain: string
  status: 'success' | 'failed' | 'abandoned'
  reference: string
  amount: number
  currency: string
  paid_at: string | null
  created_at: string
  channel: string
  customer: PaystackVerifyCustomer
  /** Present on card payments; `reusable` says whether the card can be charged again later. */
  authorization?: PaystackAuthorization
  metadata: Record<string, unknown> | null
}

export interface PaystackVerifyResponse {
  status: boolean
  message: string
  data: PaystackVerifyData
}

export interface PaystackChargeSuccessEvent {
  event: 'charge.success'
  data: PaystackVerifyData
}

export interface PaystackSubscriptionData {
  id: number
  domain: string
  status: string
  subscription_code: string
  email_token: string
  amount: number
  cron_expression: string
  next_payment_date: string | null
  createdAt: string
  customer: PaystackVerifyCustomer
  plan: {
    id: number
    name: string
    plan_code: string
    interval: string
  }
}

export interface PaystackSubscriptionDisableEvent {
  event: 'subscription.disable'
  data: PaystackSubscriptionData
}

export interface PaystackInvoicePaymentFailedEvent {
  event: 'invoice.payment_failed'
  data: {
    subscription: PaystackSubscriptionData
    customer: PaystackVerifyCustomer
    amount: number
  }
}

export type PaystackWebhookEvent =
  | PaystackChargeSuccessEvent
  | PaystackSubscriptionDisableEvent
  | PaystackInvoicePaymentFailedEvent
  | { event: string; data: Record<string, unknown> }

/** https://paystack.com/docs/payments/refunds/ — refund webhook, not the Refund API object. */
export interface PaystackRefundProcessedData {
  status: 'processed'
  transaction_reference: string
  refund_reference?: string | null
  id?: number
  amount: string | number
  currency: string
}

export interface PaystackTransferRecipientData {
  recipient_code: string
  active: boolean
  currency: string
}

export interface PaystackTransferData {
  id: number
  reference: string
  transfer_code?: string | null
  amount: number
  currency: string
  status: 'success' | 'pending' | 'otp' | 'failed' | 'reversed' | 'received' | 'blocked' | 'abandoned' | 'rejected' | string
  createdAt?: string
  updatedAt?: string
}

export interface PaystackTransferEventData extends PaystackTransferData {
  reason?: string | null
}

export type PaystackTransferEventName = 'transfer.success' | 'transfer.failed' | 'transfer.reversed'

/** POST /charge with bank_transfer: a temporary account number tied to one transaction (Pay with Transfer). */
export interface PaystackTransferChargeRequest {
  email: string
  amount: number
  reference: string
  bank_transfer: { account_expires_at: string }
  metadata: Record<string, unknown>
}

export interface PaystackTransferChargeData {
  reference: string
  status: string
  display_text?: string
  account_name: string
  account_number: string
  bank: { name: string; slug?: string; id?: number }
  account_expires_at: string
}

export interface PaystackTransferChargeResponse {
  status: boolean
  message: string
  data: PaystackTransferChargeData
}
