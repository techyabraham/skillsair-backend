# Pulse: the owner's live numbers app

Pulse is a small installable web app (PWA) at **`https://kiwi.skillsair.com/pulse/`** (staging:
`https://staging-api.skillsair.com/pulse/`). It shows who came in, where they stopped and who paid, as it happens, and sends a phone
notification for every new enrolment.

### Live numbers (Today / This month / All time, vs the same point yesterday or last month, 14-day bars)

| Number | What counts |
|---|---|
| **Enrolments** | A successful subscription or programme payment that starts access (new learners and returning learners who pay again). Not month-by-month renewals, not certificate fees. **Alert** for each one. |
| **Gave their details** | A new applicant: someone who typed in their name, email and phone on any form (offer page, career quiz, curriculum request, contact form, employer enquiry). One per applicant, at the moment they submitted. |
| **Created an account** | A learner created their SkillsAir account. Staff accounts are not counted. |
| **Renewals** | A paid monthly renewal: card renewals charged by Paystack and transfer renewals paid month by month. **Alert** for each one. |

Revenue (enrolments + renewals) is shown for today and the month.

### Where people stopped

Everyone who **came in** during the chosen period (an applicant, or an account made without
applying: "Signed up directly"), split by **where they are now**:

- **Saw the offer, went back** (for other forms: gave details, went back): no account yet.
- **Created an account, stopped at payment**: an account, but no successful subscription or
  programme payment.
- **Paid**: the applicant is marked paid, or their account has a successful payment.

"Came from" filters by form; "Where they came from" lists each form with its three-stage split
(tap a form to filter). This is computed live from `leads`, `users` and `orders` (a person's
account is linked by `leads.user_id` or the same email), cached for 15 seconds.

The first release counted "Registrations" (one per email). That number is replaced by the two
above; its old rows stay in `pulse_events`, unused.

## How it works

- **`pulse_events`** (one row per event, keyed so a retried webhook or re-run fulfilment never
  counts twice) is written from:
  - the lifecycle events billing already raises (`first_payment_success`, `resubscribed`,
    `renewal_success`), in `src/lib/lifecycle/events.ts`;
  - `afterChange` hooks (create only) on `leads` (applicant, with the form in `source`) and
    `users` (account), after the save commits (`src/hooks/pulse-people.ts`).
  Recording never throws, so Pulse can't affect a payment, signup or email.
- **`GET /api/pulse/summary`**: admins only (normal `/api/auth/login` token). The app polls it
  every 20 seconds while open, and immediately when the phone comes back to it.
- **Push**: `web-push` with VAPID keys. Every new enrolment notifies every device an admin turned
  alerts on for. Devices the push service reports gone are removed.
- **The app**: plain HTML/CSS/JS in `pulse-app/`, served by `server.ts` at `/pulse/` (same origin
  as the API, so no CORS). Service worker `pulse-app/sw.js` caches the shell and shows
  notifications. Only counts, first names, programme and amount reach the app; no emails or phones.

The migration (`20261217_090000_pulse`) creates the tables and backfills history:
enrolments and transfer renewals from `orders`, registrations from `leads` and `users`.
**Card renewals before this release left no record, so renewal history starts on the deploy day.**
Migration `20261221_090000_pulse_funnel` adds applicants and accounts, backfilled with their exact
creation times.

## Setting it up

1. Generate VAPID keys once: `npx web-push generate-vapid-keys`.
2. On the **API** service (staging and production), set:
   - `PULSE_VAPID_PUBLIC_KEY`
   - `PULSE_VAPID_PRIVATE_KEY` (secret)
   - `PULSE_VAPID_SUBJECT` = `mailto:hello@skillsair.com`
   Use different keys for staging and production. Changing the keys later means turning alerts
   off and on again on each phone.
3. Deploy, then run `npm run migrate` in the migration runner.
4. On your phone, open `/pulse/`, sign in with your admin account, then tap **Install Pulse**
   (the strip at the top, or the button above *Sign out*):
   - **Android (Chrome):** the one-tap install dialog opens.
   - **iPhone (iOS 16.4+):** a sheet shows Safari → Share → *Add to Home Screen*. Open Pulse from
     the Home Screen; iPhone only delivers web push to Home Screen apps.
   Then tap *Turn on alerts*. The install strip hides once installed; *Not now* hides it for 3 days.
5. Tap *Send a test alert* to check.

Without the VAPID keys the numbers still update live; only alerts are off.

## Endpoints

| Method | Path | |
|---|---|---|
| GET | `/api/pulse/summary` | Counts, 14-day series, revenue, latest 30 events, push public key |
| POST | `/api/pulse/push/subscribe` | `{ endpoint, keys: { p256dh, auth }, label? }` |
| POST | `/api/pulse/push/unsubscribe` | `{ endpoint }` |
| POST | `/api/pulse/push/test` | Sample enrolment alert to the caller's devices |

All need `Authorization: Bearer <admin token>`.

## Alerts (23 Dec 2026)

Only **paid enrolments and renewals** alert: a phone notification (even with Pulse closed) and a
pop-up while Pulse is open. Applicants and new accounts never alert. Each payment alerts once.

Pulse keeps the phone's alerts working by itself:
- Each time Pulse opens with notifications allowed, it checks the phone's push registration was
  made with the server's current keys (replacing it if the keys changed), and re-registers it with
  the server (Android can drop or replace a registration; the service worker also handles
  `pushsubscriptionchange`).
- A phone the push service rejects (401/403/404/410: gone, or made with other keys) is removed
  and re-registers the next time Pulse opens. Other errors are kept per phone (`last_error`).
- Until the funnel migration runs, events are still recorded and alert (without the `source`).

**Alert check** (bottom of the app, `POST /api/pulse/health`): server keys set, database up to
date (lists any Pulse migration that hasn't run), notifications allowed on this phone, this phone
registered, the last alert delivered and the last error. Each failing line says how to fix it.

## Yesterday and any date (29 Dec 2026)

The period tabs are **Today · Yesterday · This month · All time** (Today is the default). Under
them, a date row reads **Pick a date**; on one day it becomes **‹ Monday 28 December ›**: the
arrows step a day back or forward (forward from yesterday returns to Today), and tapping the date
opens the phone's calendar (any day from 1 Jan 2020 to today).

For one day, everything follows that Lagos day (00:00–24:00 WAT):
- each number for that day, compared with **the whole day before**, with the 14 days ending on it;
- money from enrolments and renewals that day;
- Where people stopped: everyone who came in that day, and where each of them is **now**;
- the day's events with their clock times (up to 100).

`GET /api/pulse/day?date=YYYY-MM-DD` (admins only; cached 30 s). The "Where every person came
from" section keeps its own period buttons.
