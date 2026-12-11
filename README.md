# Telegram Paid Access Bot

A production-ready Telegram bot that sells time-limited, single-use access to private channels. Payments are made in Telegram Stars, and every invite link is locked to the user who bought it.

![Node.js](https://img.shields.io/badge/Node.js-22.5%2B-339933?style=flat-square&logo=node.js&logoColor=white)
![Telegraf](https://img.shields.io/badge/Telegraf-4.x-26A5E4?style=flat-square&logo=telegram&logoColor=white)
![Payments](https://img.shields.io/badge/Payments-Telegram%20Stars-FFC800?style=flat-square&logo=telegram&logoColor=white)
![Storage](https://img.shields.io/badge/Storage-SQLite%20%2B%20JSON-003B57?style=flat-square&logo=sqlite&logoColor=white)
![PM2](https://img.shields.io/badge/Process%20Manager-PM2-2B037A?style=flat-square&logo=pm2&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-8A2BE2?style=flat-square)

**Contents:** [Overview](#overview) · [Features](#features) · [How It Works](#how-it-works) · [Getting Started](#getting-started) · [Configuration](#configuration) · [Adding a Channel](#adding-a-channel) · [Project Structure](#project-structure) · [Security Model](#security-model) · [Data Storage](#data-storage) · [Contributing](#contributing) · [License](#license)

---

## Overview

Telegram Paid Access Bot turns any private Telegram channel into a paid product. Users top up an in-bot wallet with Telegram Stars, then spend the balance to unlock a personal, one-time join link for the number of days they choose.

The link belongs to exactly one person. If anyone else uses it, the request is declined, the rightful owner is reassured, and admins receive a real-time alert with one-tap actions to message the user or refund them.

There is no third-party payment gateway and no manual link sharing. Install dependencies, add your bot token, and the paid-membership flow runs automatically.

## Features

### Payments and Wallet
- Wallet top-up with Telegram Stars (native, no external gateway)
- Preset recharge packages with bonuses, plus custom amounts
- Per-day pricing: members choose 1–365 days and see the total before confirming
- Channel bundles priced per day; legacy fixed-length and free trial plans remain supported
- Coupon codes, renewal discounts and win-back coupons after expiry
- Referral rewards, paid on the referred user's first recharge
- Manual UPI payments with screenshot approval, and receipts
- Peer-to-peer balance gifting and full transaction history
- Per-admin test price, so the complete flow can be tried for 1 Star without affecting real pricing

### Access Control
- One-time, user-locked join links built on `chat_join_request`
- Automatic approval of the rightful buyer and decline of everyone else
- Immediate link revocation after use, leaving no replay risk
- A `chat_member` monitor that catches joins which bypass the paid flow
- Optional auto-kick for unauthorized members

### Admin Panel
- Live dashboard header; panel grouped into Payments and Members hubs
- Add, edit, activate and deactivate channels and bundles
- Manual link generation (targeted or open)
- Find User, Tickets, Revenue report, Coupons and UPI Pending queues
- Segmented broadcast with preview
- Ban list, audit log, payment history and live channel member counts
- Multi-admin roles with granular permissions
- Settings screen for toggles, values, recharge packages, backup, restore and maintenance mode, all changeable without a restart

### Communication and Automation
- Real-time misuse and intrusion alerts with the exact link involved
- One-tap "Message this user" relay chat, which works even without a username
- One-tap refund-to-wallet for a compromised link
- Expiry reminders (default 3 and 1 day before) with a Renew button
- Automatic backup to super admins' DMs (every 12 hours by default)

### Reliability
- Automatic retries on timeouts, connection resets and flood-wait
- Instant button acknowledgement; repeat taps are ignored while an action is processing
- Screens are edited in place instead of piling up messages
- The bot waits for Telegram at boot instead of crashing
- Long-running handlers time out after 5 minutes

### User Experience
- Two-column main menu: Plans, Wallet, My Account, Help
- Expiry line on the home screen, with Back and Home on every screen

## How It Works

Every invite link uses Telegram's `creates_join_request: true` flag, so nobody joins instantly. Each user sends a join request, and the bot decides in real time whether to approve it.

```mermaid
sequenceDiagram
    actor User
    participant Bot
    participant DB as Database
    participant TG as Telegram API
    participant Channel
    actor Admin

    User->>Bot: Recharge via Stars
    Bot->>TG: sendInvoice (currency: XTR)
    TG-->>User: Payment sheet
    User->>TG: Pay
    TG-->>Bot: successful_payment
    Bot->>DB: Credit balance

    User->>Bot: Unlock channel
    Bot->>TG: createChatInviteLink (creates_join_request)
    TG-->>Bot: Personal one-time link
    Bot->>DB: Debit price
    Bot-->>User: Link (works for you only)

    User->>Channel: Open link, send join request
    Channel->>Bot: chat_join_request event
    Bot->>Bot: Requester == link owner?

    alt Same user
        Bot->>TG: approveChatJoinRequest
        Bot->>TG: revokeChatInviteLink
        TG-->>Channel: User is in
    else Someone else
        Bot->>TG: declineChatJoinRequest
        Bot-->>User: Notice: your link is still safe
        Bot-->>Admin: Misuse alert (message / refund buttons)
    end
```

As a second layer of defense, `chat_member` updates are also monitored. Anyone who joins through an old primary invite link, or is added directly, is reported with the exact link used and, if enabled, auto-kicked.

## Getting Started

### Prerequisites

| Requirement | Notes |
|---|---|
| Node.js 22.5+ | Required for the built-in `node:sqlite` module |
| Bot token | Create one with [@BotFather](https://t.me/BotFather) |
| Private channel(s) | The bot must be an admin with the *Invite Users via Link* and *Ban Users* permissions |

### Installation

```bash
git clone https://github.com/Michaelsir916/automanagebot.git
cd automanagebot
npm install
cp .env.example .env
```

Edit `.env`:

```env
BOT_TOKEN=your_bot_token_here
ADMIN_IDS=123456789
AUTO_KICK_UNPAID=true
```

> **Important:** Every admin, whether bootstrap or added later, must send `/start` to the bot at least once. Telegram does not let a bot message a user who has not started a conversation with it, and alerts and relay chat depend on this.

Start the bot:

```bash
npm start
```

### Production Deployment (PM2)

```bash
pm2 start ecosystem.config.js
pm2 save
pm2 logs paid-access-bot
```

The included `ecosystem.config.js` restarts the bot on crash and caps memory at 300 MB. Check `pm2 list` for duplicate processes: a second running copy causes 409 conflicts.

### First-Time Setup Checklist

1. Run `npm install`, then `npm start`.
2. Send `/admin` to the bot and open **Settings**.
3. For UPI payments, go to **Edit Values**, set the UPI ID and name, then turn UPI on.
4. Tap **Backup Now** once to confirm the backup file reaches your DM.
5. Run the bot under PM2 for 24/7 operation.

## Configuration

| Variable | Description | Default |
|---|---|---|
| `BOT_TOKEN` | Bot token from @BotFather | Required |
| `ADMIN_IDS` | Comma-separated Telegram user IDs. These are bootstrap super admins with permanent full access, independent of `data/admins.json` | Required |
| `AUTO_KICK_UNPAID` | Automatically remove anyone who becomes a member without going through the paid flow | `true` |

Operational settings (toggles, values, packages, reminders, maintenance mode) are managed from **Admin Panel → Settings** and take effect without a restart.

## Adding a Channel

1. Add the bot as an admin of your private channel with the permissions listed above.
2. In the bot, open **Admin Panel → Manage Channels → Add Channel**.
3. Send the channel's numeric chat ID. Forward any message from the channel to `@userinfobot`, or read it from the bot's console logs the first time it sees an update from that chat. IDs look like `-100xxxxxxxxxx`.
4. Set a title, a price per day (Stars) and a test price (Stars, for admins).

## Project Structure

Abbreviated view of the main modules:

```text
automanagebot/
├── ecosystem.config.js       # PM2 process config
├── package.json
├── .env.example
└── src/
    ├── bot.js                # Entry point, wires everything together
    ├── config.js             # Environment variables
    ├── state.js              # In-memory wizard and relay-chat state
    ├── db/                   # Data access layer (SQLite + atomic JSON)
    │   ├── atomicWrite.js
    │   ├── channels.js
    │   ├── wallets.js
    │   ├── links.js
    │   ├── payments.js
    │   ├── admins.js
    │   └── bans.js
    ├── utils/
    │   ├── ids.js
    │   ├── format.js
    │   ├── notify.js
    │   └── keyboards.js
    └── handlers/
        ├── start.js          # /start and main menu
        ├── channels.js       # Browse and unlock channels
        ├── wallet.js         # Recharge, gift, history
        ├── joinRequest.js    # Core approve/decline logic
        ├── memberGuard.js    # Unauthorized-join safety net
        ├── relayChat.js      # Admin-to-user messaging
        └── admin/            # Admin panel screens
            ├── panel.js
            ├── channelManage.js
            ├── manualLink.js
            ├── broadcast.js
            ├── walletAdmin.js
            ├── banList.js
            ├── paymentHistory.js
            ├── adminRoles.js
            └── refundAction.js
```

## Security Model

- **Deduct-after-success:** the wallet is debited only after the invite link has been created, so a Telegram API failure never charges a user for nothing.
- **Single source of truth per link:** every issued link is tracked with its owner, status and price in the `links` table of `data/bot.db`.
- **Immediate revocation:** a link is revoked on Telegram's side the moment it is used, so a screenshot of a used link is worthless.
- **Two independent guards:** `chat_join_request` handles the normal flow, and `chat_member` catches anything that arrives by another route.
- **Bootstrap admins cannot be locked out:** `ADMIN_IDS` in `.env` always has full access, regardless of `data/admins.json`.

## Data Storage

Data that grows with users or activity is stored in a SQLite database (`data/bot.db`) using Node's built-in `node:sqlite`. This covers users, wallets, payments, subscriptions, invite links, jobs, refunds, coupons, tickets, UPI payments, removed members and membership events.

Small, admin-managed settings stay as JSON files under `data/`. They are git-ignored, created automatically, and written atomically (to a temporary file, then renamed). On first start, legacy JSON files for the migrated data are imported once and renamed to `*.migrated`.

| File | Contents |
|---|---|
| `bot.db` | Users, wallets, payments, subscriptions, links, jobs, refunds, coupons, tickets, UPI payments, removed members, membership events |
| `channels.json` | Configured channels, prices, active status |
| `admins.json` | Moderators added beyond the bootstrap `ADMIN_IDS` |
| `bans.json` | Banned users |

Back up the `data/` folder regularly. The bot also does this for you every 12 hours by default.

The bot is intentionally a single-process design. To scale beyond one instance, replace the modules in `src/db/` with a networked database; handlers do not need to change, because all data access already goes through that layer.

## Contributing

Contributions, issues and feature requests are welcome. For major changes, please open an issue first to discuss what you would like to change.

```bash
git checkout -b feature/your-idea
# make your changes
git commit -m "Add: your idea"
git push origin feature/your-idea
```

Then open a pull request.

## License

Distributed under the MIT License. See `LICENSE` for details.
