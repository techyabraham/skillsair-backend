# All-access test account

This is one learner account the owner uses to see exactly what learners see and to check reported problems. By default it is **abainfotech1@gmail.com**. You can change it with the `ALL_ACCESS_EMAILS` setting, a comma-separated list; an empty value turns it off. The setting is read by `src/lib/all-access.ts`.

## What it can do
- **Open every programme**, including bonus programmes, with no enrolment, payment or start date. On the website, My Courses lists them all.
- **Mark any lesson done without watching it.** The 90% watch rule is skipped.
- **Open every quiz and retake it at any time.** There are no attempt limits or cooldowns, and it can move on without answering.
- **Open the final exam** without finishing the programme or buying the certificate.
- **Preview each programme's certificate.** This is a PDF drawn on the fly, marked TEST-PREVIEW. It is never stored, and the public certificate check doesn't recognise it.
- **See no payment or renewal prompts.**

## What it never creates
No enrolments, orders, subscriptions, certificate entitlements or real certificates are created for this account. That means:
- no emails about enrolments or completions;
- nothing added to Pulse numbers, Studio metrics or ambassador commissions;
- nothing in public certificate checks.

"Finishing" a programme returns a finished-looking answer but saves nothing. Passing the exam issues nothing, because the account has no certificate entitlement.

What it does as a learner (lessons marked done, quiz answers) is saved under its own account, like any learner's activity.

## Safety
- It gives no Studio or admin rights.
- Every other learner's access rules are unchanged, and tests check this.
- The flag is read-only: it can't be set through the API or in Studio.
- The account's id is looked up by email and cached for 10 minutes, so there is no extra database read on each request. A newly created test account is recognised within 10 minutes.
- There is no database change (the `allAccess` user field is virtual).
- Keep the account's password private: whoever signs in to it can open every programme.
