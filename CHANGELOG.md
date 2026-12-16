# Changelog

## 1.4.0
* **Wallet recharge now goes through payment channels.** The Stars invoice in the bot chat is gone. The user picks an amount, the bot makes a 1-month Stars subscription invite link for exactly that amount in a payment channel, and the wallet is credited when Telegram reports the join through that link. The Stars land in the channel's own balance (withdraw them there), not in the bot. Recharge bonus, referral reward and receipt work as before.
* **Admin -> 💳 Payment Channels:** add (chat ID or a forwarded post, bot permissions are checked), activate/deactivate, check permissions, remove. A payment channel cannot also be a selling channel.
* One user can hold one subscription per channel, so add several payment channels if people top up more than once a month. Telegram renews the subscription every 30 days without telling the bot; a background check credits the next month only if the user is still in the channel (`CHANNEL_SUB_CHECK_INTERVAL_MINUTES`, default 30; `CHANNEL_SUB_GRACE_HOURS`, default 6).
* Recharge is unavailable until at least one active payment channel exists. Old invoices that were already sent can still be paid and are credited as before.
* Wallet transactions of this kind are labelled "Channel recharge"; the revenue report shows them on their own line; backups include the new tables (`channelpay.json`).
* Refunds do not apply to these payments (the Stars are not in the bot).

## 1.3.0
* **Members choose the number of days.** New channels, single plans and bundles are priced per day: the admin sets one price per day (no length), the member taps "Choose days", types a number from 1 to 365, sees the total and confirms. Coupons, renewal discount, admin test price (flat), auto-renew (same days as bought) and the extend-on-repeat-purchase behaviour all work with it.
* **One place to buy.** The separate "Channels" menu is gone: Plans shows channels and bundles in a single list (buttons from older messages still work). Every channel is sold through its own plan that is created when the channel is added, so coupons, renewal discount, extend-on-repeat and auto-renew work for every channel. The admin prices a channel once (Channels screen); "Plans" now only lists bundles and older custom plans, and the single-channel plan wizard is removed. `src/handlers/channels.js` was deleted.
* On the "how many days" prompt, one tap gives 7 days.
* Plans and channels created by older versions keep their fixed length and price (and trial plans stay fixed). Each one has a "Switch to per-day" button in the admin panel.
* Expiry reminders respect short purchases: a "3 days left" reminder is only sent when the purchase was longer than 3 days (a 1-day purchase gets none).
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
