# Where every person came from

For every applicant, account, order and enrolment we keep two visits:

- **First visit**: the visit that first brought them. It's kept for 90 days in the site's `sa_attr` cookie.
- **Latest visit**: their most recent visit from an ad, a tagged link (`utm_*`, `fbclid`, `gclid`, `ttclid`, `ref`) or another site. It's kept in the `sa_last` cookie.

For each visit we store the full link, the site they came from (the referrer) and the time.

## How the source is named

The source label comes from `src/lib/came-from.ts`, checked in this order:

1. The tracking tag. For example, "Facebook · paid" comes from `utm_source=facebook&utm_medium=paid`.
2. An ad click id. `fbclid` gives Facebook and `gclid` gives "Google · paid".
3. The referring site. For example "Google · search", ChatGPT, or the site's name.
4. Otherwise, **Direct**. This covers someone who typed the address or used an app that hides where they came from.

The campaign is `utm_campaign` and the ad or post is `utm_content`.

## Where the data is

The same read-only fields are on `leads`, `users`, `orders` and `enrollments`: `cameFrom`, `cameFromCampaign`, `cameFromAd`, `firstLink`, `firstReferrer`, `firstVisitAt`, and the matching `latest*` fields.

- The website sends `cameFrom` with an application, a sign-up and a checkout.
- If the website sent nothing, hooks fill the fields from the earlier record (`src/hooks/came-from.ts`):
  - an account takes them from its applicant record;
  - an order takes them from its account;
  - an enrolment takes them from the order that paid for it, otherwise from its account.
- When an applicant applies again, their first visit stays the same and their latest visit is updated.
- Migration `20261227_090000_came_from` adds the columns and backfills older records:
  - applicants from their tracking tags, referrer and landing page (the link is rebuilt with its tags);
  - accounts, orders and enrolments from the person's earliest applicant record.
- Records from before the backfill hold only what those older fields recorded. They have no exact click id and no latest visit.

## Where to see it

- **Pulse** (`/pulse/`, under "Where every person came from"; `GET /api/pulse/sources?period=&kind=`, admins only):
  - totals by source and by campaign and ad;
  - every person with their links.
  - **Copy all** copies the list as tab-separated rows that paste into Google Sheets or Excel as columns. **Copy links only** copies the links, and **Download CSV** downloads the list.
  - Up to 1,500 people per period are listed.
- **Studio**:
  - A "Where they came from" section appears on each record.
  - "Came from" columns appear on the Applicants, Users, Orders and Enrolments lists, and can be filtered.
  - **Copy where they came from** / **CSV** copies or downloads every row that matches the list's filters, up to 2,000.
