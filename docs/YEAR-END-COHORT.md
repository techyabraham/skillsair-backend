# Year-end cohort: launch runbook

The same file lives in both repositories (`skillsair-backend/docs/` and `skillsair/docs/`). Keep the copies in sync.

> **VAT is OFF by default (10 Dec 2026).** New learners pay the fee plus the Paystack fee only (₦2,500 → ₦2,640), and every "₦2,830 / ₦3,376 / plus VAT" figure below is the VAT-on case. To charge VAT again set `VAT_RATE=0.075` on the API, admin and migration runner (and `NEXT_PUBLIC_VAT_RATE=0.075` on the site build), redeploy, then run `npm run paystack:plan-fees -- --execute`. **Whenever VAT is switched on or off, run `npm run paystack:plan-fees -- --execute`**: Paystack plans have fixed amounts, and until they are moved checkout stops with "Paystack plan does not match". Saving the Scholarship window does not re-amount an existing plan.

## What this release does

| Who | Monthly price | VAT | What they pay on Paystack |
|---|---|---|---|
| Learners who joined before this cohort ("legacy") | ₦2,000 | none | **₦2,031**, exactly as today |
| New learners, window open ("current") | **₦2,500** (the fee: you set it in Studio) | 7.5% = ₦187.50 | **₦2,830** (VAT ₦187.50 + Paystack fee ₦142.50) |
| Optional limited coupon ("coupon"), off by default | whatever price you give the coupon | 7.5% | price + VAT + Paystack fee (off until you switch coupons on) |
| Standard fee, once | ₦100,000 | 7.5% = ₦7,500 | ₦109,239 |
| Standard fee, monthly | ₦40,000 | 7.5% = ₦3,000 | ₦43,757 |

The Paystack fee is worked out on price + VAT, so SkillsAir still receives price + VAT in full. The certificate fee (₦10,000) is not an enrolment and carries no VAT.

Learners also choose **when to start**: Immediately, January, February or March. They pay when they enrol (which secures their price, and the coupon place) and the programme opens on the date they chose.

**Start now, any time.** A learner who chose a later date (say March) can open the programme earlier, today or in between, with the "Start my programme now" action (`POST /subscriptions/start-now`, body `{ "subscriptionId": "<id>" }`). Only the owner of the subscription can do it, only while it is active and not yet started, and only once (a second call changes nothing). What moves with it: access opens now; the month they paid for runs from today (30 days, same length of access), so the next payment falls a month from today; for card learners the Paystack monthly schedule is switched off and set up again for the new date (if Paystack cannot switch the old one off, nothing changes and they can retry; if setting up the new one hiccups, the billing job retries it); the 12-week guided plan starts today (Monday if today is a weekend). The price they locked at checkout never changes. For a later start, the guided plan is anchored to the opening day, not the payment day.

## Setting the fee and the coupon switch (Studio → Scholarship window)

- **Scholarship fee (₦ a month, before VAT):** type the number and Save. The default is ₦2,500 (₦2,830 on Paystack with VAT and the Paystack fee). It must be a whole number between ₦500 and ₦50,000.
- **What Save does:** for every published programme it creates a new Paystack plan at the new fee and switches the old plan off. This happens inside the save: if Paystack cannot create a plan for every programme, nothing is saved and Studio tells you which programme failed. Just Save again later. Saving a fee that is already set creates nothing.
- **Existing learners are not affected.** Everyone who joined at ₦2,000 keeps ₦2,000. Everyone who joined at ₦2,500 keeps ₦2,500 if you later change the fee to ₦3,000: their subscription, their renewals and their locked rate all stay on the old plan, which is switched off for sale but never deleted. A new learner cannot buy the old plan even by guessing its id.
- **A new programme** has no plan at the fee until you press Save on Scholarship window again (or run `npm run seed:year-end-cohort -- --execute`). Learners locked to an older fee only get that price on programmes that have a plan at that price.
- **Coupons are on:** the master switch, **off by default**. While it is off the site hides the coupon box, codes are refused ("Coupons are not running right now."), no coupon is promoted in emails or banners, and no coupon plans are created. Switching it on (and Save) creates a plan for each live coupon's price. Your coupons are kept either way.
- **Each coupon has its own price** (Studio → Scholarship coupons → *Price*). A code only works on the plan at its own price.
- The window's open/close dates and start dates work as before. The window must still be open for new learners to enrol.

## How the ₦2,000 promise is kept

- The migration marks every existing scholarship plan `legacy`. Nothing about those plans, their Paystack plan codes, or any existing subscription changes.
- A learner with a locked rate (restarting a programme, or a next programme within 3 days of finishing) is only ever offered the plan of the tier they joined on, with the window open or closed. Everyone who joined before this release is on ₦2,000.
- The server refuses the legacy plan for anyone without that lock, and refuses a locked learner moving onto a dearer plan. A plan with no tier set is treated as legacy, so a missing tier can never put the old price on sale.
- `paystackFee` was made exact (integer kobo) so VAT cannot cause a one-naira difference. Tests prove it gives the same result as before for every whole-naira price up to ₦300,000.

## Decisions I made (change any of them; each is small)

1. **No VAT on the ₦2,000 legacy rate**, including when those learners restart. You asked both for VAT "on every enrolment" and for existing users to stay at ₦2,000; I kept the ₦2,000 promise. To charge VAT on legacy restarts it would need new Paystack plans, because Paystack plan amounts are fixed.
2. **Standard-fee payments now carry VAT**, including month-by-month renewals of existing standard learners. Existing standard *card* subscriptions keep the amount they signed up at (Paystack is told not to change them).
3. **Coupon learners keep their coupon price only for the programme they bought** (restart). Their next programme within 3 days is at the regular fee.
4. **One coupon use per learner.** A place is held for 45 minutes while they pay (`COUPON_RESERVATION_MINUTES`), then released. A payment that arrives after the hold expired is still honoured, so the count can pass 100 by a few in that rare case.
5. **The coupon only works while the scholarship window is open and Coupons are on** (a coupon cannot sell the scholarship when it is closed).
6. **Start dates** default to midnight, 1 January / 1 February / 1 March 2027, Lagos time. Change them in Studio → Scholarship window → *Start dates learners can choose*.
7. **Pay now, start later.** The first paid month runs from the start date. Learners who pay by card are charged now as a plain card payment, and Paystack's monthly billing is set up to begin one month after the start date. Bank transfer and OPay learners simply pay month by month as usual. A learner who pays after the date they chose starts immediately.
8. Until they start, learners see "Your programme opens on …" instead of the course, get no "start learning" nudges, and the WhatsApp welcome is held back. Their free bonus courses are available from the day they pay.

## Deploy order

Do the backend first, the frontend second. Use a quiet moment; steps 3 and 4 are short.

1. **Back up the database.**
2. **Deploy the backend** and run `npm run migrate`. It applies `20261202_090000_year_end_cohort` (adds the tier, start date, coupons and start options; backfills `legacy`). Check:
   `select name, kind, scholarship_tier from plans;` shows your existing ₦2,000 plans as `legacy`.
3. **Update the standard Paystack plans for VAT:** `npm run paystack:plan-fees` (dry run), then `npm run paystack:plan-fees -- --execute`. The ₦2,000 plans must report as already correct (₦2,031). *Until this runs, card checkout for standard plans shows "Paystack plan does not match".*
4. **Create the plans:** `npm run seed:year-end-cohort` (dry run, read it), then `npm run seed:year-end-cohort -- --execute` (or just Save Scholarship window in Studio, which does the same). It uses the fee in Studio (₦2,500 by default; `--fee 3000` to set another). It also sets each programme's scholarship price to the fee. There is **no default coupon**; to create one: `--code SOMECODE --coupon-price 2000 --places 100 --ends 2026-12-31T23:59:00+01:00`, then tick **Coupons are on** in Studio when you want it live.
5. **Deploy the frontend.**
6. **In Studio → Scholarship window:** open the window, **set "Opens at" to now** (the reopening email is only sent to people who applied *before* that moment, so a stale date means nobody gets it), and set a new closing date and cohort label. Set the start dates if you do not want the defaults. If you want a coupon, check Studio → Scholarship coupons shows it with the right price and dates, and tick **Coupons are on**.
7. **Do the Paystack test-mode checks below before announcing anything.**

Rollback: redeploy the previous backend and frontend, then `npm run migrate:down` to remove the new tables and columns. Your existing ₦2,000 plans and subscriptions are never modified by this release, so they are unaffected either way.

## Check in Paystack test mode before launch (I could not do this)

All of this was tested against a real database with a faked Paystack. Two Paystack behaviours I am relying on need confirming against Paystack itself, with test keys:

1. A card learner who chooses a later start: complete a test payment with `startMonth` set, then confirm in the Paystack dashboard that a **subscription was created with its first charge on the date one month after the start date**, and that the saved card was accepted. (If Paystack rejects the date, the order job logs `deferred_billing_schedule_failed` every 5 minutes and the learner has paid but will not be billed automatically. Watch for it.)
2. A normal card checkout on the current plan: the amount on Paystack's page must equal the totals in the table above (₦2,830 at ₦2,500).

## Needs your action

- **WhatsApp templates.** Six approved templates have "₦2,000 a month" written in them, and approved text can't be changed from here. The system now sends them **only to learners whose price is ₦2,000**; everyone else gets the email (which quotes their own price). Re-submit these to Meta with the price as a variable, then remove the guard: `skillsair_offer_reminder`, `skillsair_window_closing`, `skillsair_window_open` (also the 15-minute waitlist job, switched off by `WINDOW_OPEN_TEMPLATE_PRICE` in `lead-followups.ts`), `skillsair_payment_failed`, `skillsair_access_paused`, `skillsair_resume_offer`. Until then, waitlist leads are **not** WhatsApped when the window opens.
- **VAT.** I am not a tax adviser. Please confirm with your accountant that, and at what rate, VAT applies to your training fees, and how you will remit it. The rate is `VAT_RATE` (default `0.075`; set `0` to switch VAT off everywhere without a deploy).
- **Reports.** The admin "Revenue" figure sums order totals, so it now includes VAT (and already included the passed-on Paystack fee). MRR uses plan prices and is correct. Each order records its `price`, `vat` and `paystackFee` in its metadata if you want a net figure.

## Emailing everyone who has not enrolled ("It's open again")

This is automatic: once the window is open, the hourly lifecycle run (at five past each hour) sends the **W1 "It's open again"** email to every person who applied before the window reopened and has not paid. It now says the price with VAT, that they can choose a start date, and, while a coupon is live and has places, the code and how many places are left. The button carries the coupon, so it is already applied when they land on their offer. It is not "everyone, instantly", for these reasons:

1. **It must be switched on.** Marketing email only sends when `LIFECYCLE_DRY_RUN=false` and `LIFECYCLE_LIVE_TRACKS` includes `A` on the production backend. I cannot see your production settings. Check them first; if the engine is in dry-run, nobody is emailed.
2. **Sending hours: 8am to 8pm Lagos time, never on a Sunday.** Open it on a Saturday morning and people are emailed that morning; open it on a Saturday night or a Sunday and they are emailed from 8:05am on Monday. (Tested: nothing at 9pm Saturday or on Sunday, everything on Monday morning.)
3. **Pace.** At most 500 marketing emails per hourly run (`LIFECYCLE_MAX_MARKETING_PER_RUN`), and one marketing email per person per day. A list of 3,000 takes about 6 sending hours. Do not raise the limit during email warm-up (`docs/email-deliverability.md`).
4. **Three-day expiry.** If a person's email has not gone out within 3 days of the window opening, it is skipped rather than sent late.
5. **Consent.** On this codebase everyone who gave an email address is on the marketing list until they opt out (see `src/lib/marketing-permission.ts`), so people who never ticked a box are emailed too. Anyone who opted out (unsubscribe, STOP, preference centre), turned "offers" off, whose address bounced or complained, or who has had no engagement for 90 days ("sunset") is not. No marketing email is sent to them by design.
6. **Weekly cap.** Someone who has already had 3 marketing emails in the past 7 days is held back until that clears.
7. **Who is covered.** People who started an application on the site (including those who then created an account). A person who created an account directly, without ever applying, has no application record and is **not** reached by this email. Count them (and everyone else) before launch:

```sql
-- People who applied and have not paid, by whether they can be emailed
select status, opted_out_at is not null as opted_out,
       email_suppressed is not null as suppressed, sunset_at is not null as sunset, count(*)
from leads where status in ('new','contacted','offer_viewed','account_created')
group by 1,2,3,4 order by 5 desc;

-- Registered, never applied, never paid (not reached by the email above)
select count(*) filter (where coalesce(u.marketing_consent, 'unknown') <> 'opted_out') as can_be_emailed, count(*) as total
from users u
where u.role = 'student'
  and not exists (select 1 from leads l where lower(l.email) = lower(u.email))
  and not exists (select 1 from orders o where o.user_id = u.id and o.status = 'success')
  and not exists (select 1 from enrollments e where e.student_id = u.id);
```

Before you open the window, set it to open and run `npm run lifecycle:dry-run -- --run-now` on production (nothing is sent): it prints how many people W1 would reach and why others are held back. Then watch Admin → Lifecycle emails during the first day.

## Running it

- Share a coupon link: `https://skillsair.com/apply/offer?programme=<slug>&coupon=<CODE>` (only while coupons are on).
- Switch all coupons off instantly: untick **Coupons are on** in Studio → Scholarship window. To stop just one: untick *Active* on it in Studio → Scholarship coupons.
- Places used: `select status, count(*) from coupon_redemptions r join scholarship_coupons c on c.id = r.coupon_id where c.code = '<CODE>' group by 1;`
- Never extend a sold-out or ended coupon quietly; create a new one with its own code and dates.
- Logs worth watching: `deferred_billing_schedule_failed`, `coupon_paid_after_hold_expired`, `whatsapp_window_open_skipped_template_price_is_stale`.

## Tests

- `npm test`: the unit tests (pricing, tiers, locks, access, lifecycle, emails, WhatsApp guards).
- `npm run test:integration`: needs a throwaway Postgres with `npx payload migrate` applied, plus Redis. Includes 150 people racing for 100 coupon places, the end-to-end scenarios (checkout, later starts, and "start now"), and 8 scenarios that run the real lifecycle engine to show exactly who gets the reopening email and when (every row of the price table, the locked ₦2,000 rate, later starts by card and by transfer, retries, and rollbacks). It runs in production mode so the schema comes only from the migrations. These scripts can exit 0 even when a check fails: look for `not ok` in the output (`... | grep -c 'not ok'` must print 0).
