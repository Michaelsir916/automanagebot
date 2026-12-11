<div align="center">

<img width="100%" src="https://capsule-render.vercel.app/api?type=waving&height=240&color=gradient&customColorList=6,11,20&text=Telegram%20Paid%20Access%20Bot&fontAlign=50&fontAlignY=38&fontSize=44&fontColor=ffffff&desc=Wallet-based%20paid%20channel%20access%20%E2%80%A2%20powered%20by%20Telegram%20Stars&descAlign=50&descAlignY=58&animation=fadeIn" alt="Telegram Paid Access Bot banner" />

<a href="https://git.io/typing-svg">
  <img src="https://readme-typing-svg.demolab.com/?font=Fira+Code&weight=600&size=22&duration=2800&pause=900&color=58A6FF&center=true&vCenter=true&width=700&lines=Sell+access+to+private+channels+with+%E2%AD%90+Stars;One-time%2C+user-locked+join+links;Automatic+misuse+detection+%26+auto-kick;Full+wallet+%2B+admin+control+panel" alt="Typing SVG" />
</a>

<br/>

<p>
  <img src="https://img.shields.io/badge/Node.js-22.5%2B-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js 22.5+" />
  <img src="https://img.shields.io/badge/Telegraf-4.x-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegraf 4.x" />
  <img src="https://img.shields.io/badge/Payments-Telegram%20Stars-FFC800?style=for-the-badge&logo=telegram&logoColor=black" alt="Telegram Stars" />
  <img src="https://img.shields.io/badge/License-MIT-8A2BE2?style=for-the-badge" alt="MIT License" />
  <img src="https://img.shields.io/badge/PRs-welcome-2ECC71?style=for-the-badge" alt="PRs Welcome" />
</p>

<p>
  <img src="https://img.shields.io/badge/Storage-SQLite%20%2B%20Atomic%20JSON-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite" />
  <img src="https://img.shields.io/badge/Process%20Manager-PM2-2B037A?style=flat-square&logo=pm2&logoColor=white" alt="PM2" />
  <img src="https://img.shields.io/badge/Deployment-VPS%20%7C%20Self--Hosted-FF6F61?style=flat-square" alt="Self-hosted" />
  <img src="https://img.shields.io/badge/Status-Production%20Ready-2ECC71?style=flat-square" alt="Production ready" />
</p>

**Sell time-limited, single-use access to private Telegram channels, paid entirely in ⭐ Telegram Stars, with zero-trust link protection built in.**

[✨ Features](#-features) · [🔄 How It Works](#-how-it-works) · [🚀 Getting Started](#-getting-started) · [⚙️ Configuration](#%EF%B8%8F-configuration) · [🗂️ Structure](#%EF%B8%8F-project-structure) · [🔒 Security](#-security-model) · [📄 License](#-license)

</div>

---

## 📖 Overview

**Telegram Paid Access Bot** turns any private Telegram channel into a paid product. Users top up an in-bot **wallet** with **Telegram Stars ⭐**, then spend it to unlock a **personal, one-time join link** for the number of days they choose.

The link belongs to exactly one person. If anyone else tries it, the request is declined, the rightful owner is reassured, and admins get a real-time alert with one-tap **message** and **refund** actions.

> 💡 No third-party payment gateway. No manual link sharing. Install, add your bot token, and the paid-membership flow runs by itself.

<br/>

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 💰 Payments & Wallet
- ⭐ Top up with **Telegram Stars** (native, no gateway)
- 🎁 Recharge bonus packages + custom amounts
- 📅 **Per-day pricing**: members pick 1–365 days and see the total first
- 📦 Channel **bundles**; legacy fixed plans and free trials still work
- 🏷️ Coupon codes, renewal discounts, win-back coupons
- 🤝 Referral rewards on the referred user's first recharge
- 🇮🇳 Manual **UPI** payments with screenshot approval
- 🧾 Receipts and full transaction history
- 💸 Peer-to-peer balance gifting
- 🧪 **Per-admin test price**: try the whole flow for 1⭐

</td>
<td width="50%" valign="top">

### 🔐 Access Control
- 🔗 One-time, **user-locked** links via `chat_join_request`
- ✅ Auto-approve the rightful buyer
- ❌ Auto-decline everyone else
- ⚡ Link **revoked instantly** after use, no replay risk
- 🛡️ `chat_member` safety net catches bypass joins
- 🚪 Optional **auto-kick** for unauthorized members

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🛠️ Admin Panel
- 📊 Live dashboard header, grouped **Payments** and **Members** hubs
- 📢 Add / edit / activate / deactivate channels and bundles
- 🔑 Manual link generation (targeted or open)
- 🔍 Find User, 🎫 Tickets, 📈 Revenue report, 🎟️ Coupons, ⏳ UPI Pending
- 📣 Segmented **broadcast** with preview
- 🚫 Ban list, 📜 audit log, 💳 payment history
- 👑 Multi-admin roles with granular permissions
- ⚙️ Settings: toggles, values, packages, backup, restore, maintenance mode (no restart needed)

</td>
<td width="50%" valign="top">

### 💬 Communication & Automation
- 🚨 Real-time misuse and intrusion alerts
- 💌 One-tap **"Message this user"** relay, works without a username
- 🔄 One-tap **refund-to-wallet** for a compromised link
- 🔔 Expiry reminders (3 and 1 day before) with a **Renew** button
- 💾 Automatic backup to super admins' DMs every 12 hours

### 📶 Built for Slow Networks
- 🔁 Auto-retry on timeouts, resets and flood-wait
- ⚡ Instant button response, duplicate taps ignored
- 🖼️ Screens edit in place, no message clutter
- 🕒 Waits for Telegram at boot instead of crashing
- ⏱️ 5-minute timeout on long-running handlers

</td>
</tr>
</table>

<br/>

## 🔄 How It Works

Every invite link uses Telegram's `creates_join_request: true` flag, so nobody joins instantly. They send a **join request**, and the bot decides in real time.

```mermaid
sequenceDiagram
    actor User
    participant Bot
    participant DB as Database
    participant TG as Telegram API
    participant Channel
    actor Admin

    User->>Bot: Recharge ⭐ via Stars
    Bot->>TG: sendInvoice (currency: XTR)
    TG-->>User: Payment sheet
    User->>TG: Pay
    TG-->>Bot: successful_payment
    Bot->>DB: Credit balance

    User->>Bot: 🔓 Unlock channel
    Bot->>TG: createChatInviteLink(creates_join_request)
    TG-->>Bot: Personal one-time link
    Bot->>DB: Debit price
    Bot-->>User: 🔗 Your link (works for you only)

    User->>Channel: Tap link → join request
    Channel->>Bot: chat_join_request event
    Bot->>Bot: requester == link owner?

    alt ✅ Same user
        Bot->>TG: approveChatJoinRequest
        Bot->>TG: revokeChatInviteLink
        TG-->>Channel: User is in
    else ❌ Someone else
        Bot->>TG: declineChatJoinRequest
        Bot-->>User: ⚠️ "Your link is still safe"
        Bot-->>Admin: 🚨 Misuse alert (message / refund buttons)
    end
```

> 🛡️ **Second layer of defense:** `chat_member` updates are monitored too, so anyone who joins through an old primary invite link, or is added directly, is reported with the exact link used and (optionally) auto-kicked.

<br/>

## 🚀 Getting Started

### 📋 Prerequisites

| Requirement | Notes |
|---|---|
| 🟢 **Node.js 22.5+** | Needed for the built-in `node:sqlite` module |
| 🤖 **Bot token** | From [@BotFather](https://t.me/BotFather) |
| 📢 **Private channel(s)** | Bot must be an **admin** with *Invite Users via Link* and *Ban Users* permissions |

### 📥 Installation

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

> [!IMPORTANT]
> Every admin (bootstrap or added later) must send `/start` to the bot at least once. Telegram won't let a bot message a user who hasn't started a conversation with it, and alerts and relay chat depend on this.

Run it:

```bash
npm start
```

<details>
<summary><b>🔧 Deploying with PM2 (recommended for a VPS)</b></summary>
<br/>

```bash
pm2 start ecosystem.config.js
pm2 save
pm2 logs paid-access-bot
```

The included `ecosystem.config.js` auto-restarts on crash and caps memory at 300 MB.

> [!WARNING]
> Check `pm2 list` for duplicate processes. A second running copy causes 409 conflicts.

</details>

### ✅ First-Time Setup Checklist

1. `npm install`, then `npm start`
2. Send `/admin` to the bot and open **⚙️ Settings**
3. For UPI: **Edit Values** → set UPI ID and name → turn UPI **ON**
4. Tap **💾 Backup Now** once to confirm the file reaches your DM
5. Run under **PM2** for 24/7 uptime

<br/>

## ⚙️ Configuration

| Variable | Description | Default |
|---|---|---|
| `BOT_TOKEN` | Your bot token from @BotFather | *required* |
| `ADMIN_IDS` | Comma-separated Telegram user IDs. **Bootstrap super admins** with permanent full access, independent of `data/admins.json` | *required* |
| `AUTO_KICK_UNPAID` | Auto-kick anyone who becomes a member without going through the paid flow | `true` |

> 🎛️ Everything else (toggles, values, packages, reminders, maintenance mode) is changed from **Admin Panel → ⚙️ Settings** and applies instantly, no restart.

<br/>

## 📢 Adding a Channel

1. Add the bot as an **admin** in your private channel with the permissions above
2. In the bot: **Admin Panel → Manage Channels → ➕ Add Channel**
3. Send the channel's numeric chat ID. Forward any message from the channel to `@userinfobot`, or read it from the bot's console logs (IDs look like `-100xxxxxxxxxx`)
4. Set a title, a **price per day (⭐)**, and a **test price (⭐ for admins)**

<br/>

## 🗂️ Project Structure

```text
automanagebot/
├── ecosystem.config.js       # PM2 process config
├── package.json
├── .env.example
└── src/
    ├── bot.js                # Entry point, wires everything together
    ├── config.js             # Environment variables
    ├── state.js              # In-memory wizard & relay-chat state
    ├── db/                   # Data layer (SQLite + atomic JSON)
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
        ├── start.js          # /start, main menu
        ├── channels.js       # Browse + unlock channels
        ├── wallet.js         # Recharge, gift, history
        ├── joinRequest.js    # 🔐 Core approve/decline logic
        ├── memberGuard.js    # Unauthorized-join safety net
        ├── relayChat.js      # Admin ↔ user messaging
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

<br/>

## 🔒 Security Model

| 🛡️ Protection | How it works |
|---|---|
| **Deduct-after-success** | Wallet is debited only after the invite link is created, so an API failure never charges a user for nothing |
| **Single source of truth** | Every link is tracked with owner, status and price in the `links` table of `data/bot.db` |
| **Immediate revocation** | A used link is revoked on Telegram's side at once; a screenshot of it is worthless |
| **Two independent guards** | `chat_join_request` handles the normal flow, `chat_member` catches anything that slips through |
| **Admins can't be locked out** | `ADMIN_IDS` in `.env` always has full access, whatever `data/admins.json` says |

<br/>

## 💾 Data Storage

Everything that grows with users or activity is stored in **SQLite** (`data/bot.db`, Node's built-in `node:sqlite`): users, wallets, payments, subscriptions, invite links, jobs, refunds, coupons, tickets, UPI payments, removed members and membership events.

Small admin-managed settings stay as JSON under `data/` (git-ignored, auto-created), written **atomically** to a temp file and then renamed. On first start, legacy JSON files for the moved data are imported once and renamed to `*.migrated`.

| 📁 File | Contents |
|---|---|
| `bot.db` | Users, wallets, payments, subscriptions, links, jobs, refunds, coupons, tickets, UPI payments, removed members, membership events |
| `channels.json` | Configured channels, prices, active status |
| `admins.json` | Moderators added beyond the bootstrap `ADMIN_IDS` |
| `bans.json` | Banned users |

> 💡 Back up the `data/` folder regularly. The bot already does it for you every 12 hours by default.
>
> This is intentionally a single-process design. To scale past one instance, swap the modules in `src/db/` for a networked database; handlers don't need to change.

<br/>

## 🤝 Contributing

Contributions, issues and feature requests are welcome! For major changes, please open an issue first.

```bash
git checkout -b feature/your-idea
# make your changes
git commit -m "Add: your idea"
git push origin feature/your-idea
```

Then open a pull request.

<br/>

## 📄 License

Distributed under the **MIT License**. See `LICENSE` for details.

<br/>

<div align="center">

<img width="100%" src="https://capsule-render.vercel.app/api?type=waving&height=120&color=gradient&customColorList=6,11,20&section=footer" />

**⭐ If this project is useful to you, consider giving it a star!**

</div>
