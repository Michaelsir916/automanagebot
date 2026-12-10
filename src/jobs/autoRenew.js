const scheduler = require('./scheduler');
const { Markup } = require('telegraf');
const { btn } = require('../utils/keyboards');
const subscriptionsDb = require('../db/subscriptions');
const plansDb = require('../db/plans');
const walletsDb = require('../db/wallets');
const adminsDb = require('../db/admins');
const config = require('../config');
const { notifyAdmins } = require('../utils/notify');
const { renewalPrice } = require('../services/pricing');
const { t } = require('../utils/i18n');
const { escapeHtml, fmtDay } = require('../utils/format');

// NOTE on design: real Telegram Stars "subscription" invoices auto-charge
// on Telegram's own billing cycle - a bot can't reach in and trigger one on
// demand. Since this bot already tracks a Stars-denominated balance per
// user (db/wallets.js), auto-renew here means: debit that same wallet for
// the plan's price when a subscription is about to expire. This is
// consistent with how every other purchase in this bot works, and it's the
// only way a *bot-initiated* recurring charge is actually possible.
async function processDueRenewals(telegram, now = new Date()) {
  const intervalMs = Math.max(1, config.AUTO_RENEW_CHECK_INTERVAL_MINUTES) * 60 * 1000;
  const due = subscriptionsDb.listGroupsDueForRenewal(intervalMs, now);
  if (due.length === 0) return;

  for (const { groupId, planId, userId, periodDays } of due) {
    const plan = planId ? plansDb.getById(planId) : null;

    // Auto-renew was on but we don't know what plan/price to re-charge
    // (e.g. the plan was deleted, or this predates the plans system) -
    // safest is to just turn it off and let it expire+kick normally.
    if (!plan) {
      subscriptionsDb.setGroupAutoRenew(groupId, false);
      continue;
    }

    // Per-day plans renew for the same number of days the member bought.
    const days = plan.perDay ? periodDays : plan.durationDays;
    if (!(days > 0)) {
      subscriptionsDb.setGroupAutoRenew(groupId, false);
      continue;
    }

    const price = renewalPrice(plan, userId, days); // same price rules as the plan screen (renewal discount, admin test price)
    const balance = walletsDb.getBalance(userId);

    if (balance < price) {
      subscriptionsDb.setGroupAutoRenew(groupId, false);
      try {
        await telegram.sendMessage(
          userId,
          t(userId, 'autorenew_failed', { title: escapeHtml(plan.title), balance, price }),
          { parse_mode: 'HTML', ...Markup.inlineKeyboard([[btn(t(userId, 'btn_wallet'), 'menu_wallet')]]) }
        );
      } catch (err) {
        console.error(`[autoRenew] notify (insufficient balance) failed for ${userId}:`, err.message);
      }
      continue;
    }

    walletsDb.addTransaction(userId, -price, 'plan_auto_renew', { planId: plan.id, planTitle: plan.title, channelIds: plan.channelIds.slice(), days });
    const renewed = subscriptionsDb.renewGroup(groupId, days);

    try {
      await telegram.sendMessage(
        userId,
        t(userId, 'autorenew_ok', {
          title: escapeHtml(plan.title), price,
          date: fmtDay(renewed.length ? renewed[0].expiresAt : new Date())
        }),
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      console.error(`[autoRenew] notify (success) failed for ${userId}:`, err.message);
    }

    await notifyAdmins(telegram,
      `🔁 <b>Auto-renewed</b>\n\nPlan: ${plan.title}\nUser: ${userId}\nCharged: ${price}⭐`);
  }
}

function start(bot) {
  const intervalMs = Math.max(1, config.AUTO_RENEW_CHECK_INTERVAL_MINUTES) * 60 * 1000;

  scheduler.every('autoRenew', intervalMs, () => processDueRenewals(bot.telegram));

  console.log(`[autoRenew] Checking for renewals due every ${config.AUTO_RENEW_CHECK_INTERVAL_MINUTES} minute(s).`);
}

module.exports = { start, processDueRenewals };
