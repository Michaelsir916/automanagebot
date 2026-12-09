# Changelog

## 1.3.0
* Users, wallets, payments, subscriptions, invite links, jobs, refunds, coupons, tickets, UPI payments, removed members and membership events now live in SQLite (`data/bot.db`, built-in `node:sqlite`, no new dependency). Indexed lookups replace full-file reads and rewrites; each wallet change is one transaction.
* First start imports the old JSON files of that data once and renames them to `*.migrated`.
* Backups keep the same format (old backups restore fine); restore of these four datasets is one transaction.
* Removed the unbounded in-memory `lastWrite` map (user `lastSeen` is now compared with the stored value).
* Requires Node.js >= 22.5.
* One shared scheduler (`src/jobs/scheduler.js`) replaces four separate timers; tasks run one at a time and can no longer overlap.
* Per-user flood guard (20 messages/taps per 10 s; payments and join requests are never limited).
* Broadcast reads recipients from SQL in batches of 200 instead of loading every user; segment counts, the admin dashboard, revenue statistics and the referral leaderboard are now SQL queries (date-filtered) instead of full scans.
* Expiry reminders and win-back messages load only the subscriptions inside their time window (range query) instead of every subscription every 15 minutes.
* Purchase/unlock double-tap memory is now size-capped (`src/utils/recent.js`).

## 1.2.0
* Payments: charge-ID idempotency, strict pre-checkout/payment validation, rejected-payment records, crash reconciliation, update-id dedup, `/paysupport`.
* Refund ledger, `/charges`, `/refund`, `/revoke`; refunds are idempotent and keyed.
* Multi-channel purchases are all-or-nothing and tied to one payment.
* Durable job queue (removal + link revocation) with backoff and dead-job alerts; `/jobs`.
* Invite links expire; expired links revoked; "Access links" button for subscribers.
* Channel permission checks; confirmations on destructive actions; audit coverage.
* Roles: Super Admin, Moderator, Support, Read-only.
* Member activity log (`/memberlog`) with explicit coverage notice.
* Precise statistics (Stars vs UPI vs wallet, per-channel split of bundles) - see docs/METRICS.md.
* Startup config validation, log redaction, jittered 429 handling, wizard timeouts, pagination, restore-test script, automated tests (`npm test`).
* Fix: channel buttons (edit price/duration/toggle/delete) were swallowed by the generic channel-detail handler; patterns are now anchored.
