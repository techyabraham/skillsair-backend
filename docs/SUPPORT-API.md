# Support chat API

The support chat runs on a self-hosted Chatwoot (WhatsApp + website chat). An AI agent service, `skillsair-support-agent` (separate private repo), answers first and hands hard cases to the team. This backend gives that agent the few account facts a support reply needs, and relays WhatsApp to Chatwoot.

## Settings

| Variable | What it does |
|---|---|
| `SUPPORT_API_TOKEN` | Shared secret (≥ 32 random characters) the agent sends as `Authorization: Bearer …` to every agent route below. Unset = those routes answer 404. |
| `CHATWOOT_WEBSITE_HMAC_TOKEN` | The website inbox's identity-validation token. Used only to sign `chat-identity`; never sent to browsers. |
| `CHATWOOT_WHATSAPP_RELAY_URL` | The Chatwoot WhatsApp inbox's webhook URL. When set, see "WhatsApp relay". |

## Agent routes (Bearer `SUPPORT_API_TOKEN`)

Valid agent calls skip the general per-IP limit (the agent serves every chat from one server) and use their own budgets instead.

- `GET /api/support/learner?phone=+234…` or `?userId=123` → `{ found: false }` or `{ found: true, learner }`. The learner summary has first name, a masked email (`ad****@gmail.com`), enrolments with progress, subscriptions (status, period end, card or monthly payment), the last 5 orders (reference, status, amount), certificates with verify links, certificate entitlements and dashboard links. It never has the full email, phone number, card details or Paystack codes.
  - A phone number is matched through the applicant record's phone hash (user phone numbers are encrypted), then the lead's linked account or the account with the lead's email. Learners without an applicant record aren't found by phone; the agent then uses the email code.
- `POST /api/support/login-link` `{ userId }` → emails the normal password-reset link to the account's own address. `{ sent: true }`, or `{ sent: false, reason }` (`too_many_requests`: 3 an hour per address, shared with Forgot password).
- `POST /api/support/email-code/start` `{ email, conversationRef }` → if an account uses that email, emails a 6-digit code ("Support chat code" in the email editor). Same answer whether or not the account exists. At most 3 codes an hour per address and 5 per conversation.
- `POST /api/support/email-code/check` `{ email, code, conversationRef }` → `{ verified: true, userId }` or `{ verified: false, reason: 'wrong' | 'expired' | 'locked' }`. A code works for 10 minutes, once, in the conversation that asked for it, and is gone after 5 wrong tries.

- `GET /api/support/programmes` → published programmes (title, slug, phone-friendly, page link) and the apply link.
- `GET /api/support/offer?programme=<slug>[&userId=]` → today's price for that programme exactly as the offer page computes it (the learner's locked rate when `userId` is a verified learner): scholarship monthly price and total while a window is open, standard fee, closing date, start options, requirements, phone-friendliness. It also gives the certificate fee (`certificateFee`, from `CERTIFICATE_PRICE_NGN`, default ₦10,000), which the agent quotes openly when asked.
- `GET /api/support/payment?reference=SAS-…` → for the "my payment didn't go through" message the site pre-fills: `{ found: false }`, or the order's status, the programme, the amount, whether the learner now has access, and the account's masked email. While our order is still pending, Paystack is asked too (`gatewayStatus`), so "paid at Paystack but not fulfilled" shows up for a person to fix.
- `POST /api/support/payment/confirm` `{ reference }` → for a payment that went through but gave no access: confirms it with Paystack (reference, amount and currency must match, exactly as the checkout's own verification) and enrols the learner. `{ outcome: 'already_active' | 'fulfilled_now' | 'not_paid' | 'mismatch' | 'not_found' }`. Paystack is the only proof accepted; a receipt screenshot never enrols anyone. Safe to repeat.
- `POST /api/support/team-report` `{ key, subject, text }` → emails the owner's alert address (`ALERT_EMAIL`, else `LEAD_SUMMARY_EMAIL`) with subject `[Imisi] …`. At most one email per `key` per day; 10 calls an hour. Used for Imisi's weekly report and daily self-test failures. Returns `{ sent }`.
- `POST /api/support/enrol` `{ firstName, lastName, email, phone?, programme, startMonth?, conversationRef }` → enrolment inside the chat (`src/lib/chat-enrol.ts`):
  - It finds the account with that email or creates one (random password; the learner sets their own from the reset email). It links or creates the applicant record.
  - It prices the scholarship monthly plan exactly as checkout does (bank-transfer billing, Paystack fee included), or the learner's next month on a month-by-month plan.
  - It asks Paystack for a **Pay with Transfer** account number for this one order, valid 6 hours.
  - Returns `{ started: true, reference, accountNumber, accountName, bankName, amountNaira, expiresAt, programme, startsAt, renewal, newAccount, userId, accountEmail }`, or `{ started: false, reason: unknown_programme | no_monthly_plan | already_enrolled | not_allowed, message? }`.
  - Paying the exact amount fires `charge.success` for the reference, and the existing Paystack webhook enrols them. This endpoint grants nothing.
  - Orders are marked `channel: support_chat` in their metadata.
  - Budgets: 4 an hour per email, 6 an hour per conversation.
  - **Paystack may need to switch on Pay with Transfer through the Charge API for the integration:** ask support@paystack.com. Until then this answers with an error, and the agent falls back to the website checkout link.

## Website chat identity (signed-in learner)

`GET /api/support/chat-identity` (the learner's normal access token) → `{ identifier: 'skillsair-user-<id>', identifierHash, name, email }`. The frontend passes these to `window.$chatwoot.setUser(identifier, { name, email, identifier_hash })` and calls `window.$chatwoot.reset()` on logout. Chatwoot marks the contact as verified; the agent shares account details only for verified contacts.

## WhatsApp relay

Meta sends a number's webhooks to one address. It stays `POST /api/whatsapp/webhook` here, so STOP/START opt-outs, lead logging and scoring keep working. With `CHATWOOT_WHATSAPP_RELAY_URL` set:

- every signed delivery is passed on unchanged (same raw body and `X-Hub-Signature-256`) to Chatwoot, with one retry on a network or 5xx error;
- this backend sends **no free-text WhatsApp replies** (no acknowledgements, quick-reply answers or FAQ assistant), because the agent and team in Chatwoot reply. Templates (offer ready, payment help, welcome…) are still sent from here when `WHATSAPP_ENABLED=true`.

Switching the relay on: create the WhatsApp inbox in Chatwoot (manual setup, same phone number ID and access token), copy its webhook URL into `CHATWOOT_WHATSAPP_RELAY_URL`, and keep Meta's webhook pointing at this backend.
