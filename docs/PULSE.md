# Pulse: the owner's live numbers app

Pulse is a small installable web app (PWA) at **`https://kiwi.skillsair.com/pulse/`** (staging:
`https://staging-api.skillsair.com/pulse/`). It shows four numbers as they happen, and sends a
phone notification for every new enrolment.

| Number | What counts |
|---|---|
| **Enrolments** | A successful subscription or programme payment that starts access (new learners and returning learners who pay again). Not month-by-month renewals, not certificate fees. |
| **Registrations** | The first time an email address enters SkillsAir, as an applicant (lead) or a learner account. Counted once per person, ever. Staff accounts are not counted. |
| **Offer views** | An applicant opening their offer for the first time. Counted once per applicant (later looks don't count again), like Studio's "Offer viewed". |
| **Renewals** | A paid monthly renewal: card renewals charged by Paystack and transfer renewals paid month by month. |

Each number shows today, this month and all time, compared with the same point yesterday or last
month, plus the last 14 days. Revenue (enrolments + renewals) is shown for today and the month.

## How it works

- **`pulse_events`** (one row per event, keyed so a retried webhook or re-run fulfilment never
  counts twice) is written from:
  - the lifecycle events billing already raises (`first_payment_success`, `resubscribed`,
    `renewal_success`), in `src/lib/lifecycle/events.ts`;
  - an `afterChange` hook on `leads` and `users` (create only), after the save commits;
  - an `afterChange` hook on `leads` when `offerViewCount` goes from 0 to 1 or more.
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

Migration `20261219_090000_pulse_offer_views` adds offer views and backfills applicants who had
already viewed their offer. The time of a past first view was never stored, so **backfilled offer
views are dated to the day the applicant applied** (most open their offer straight away). Offer
views from this release on are timed exactly.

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
