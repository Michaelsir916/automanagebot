const { Markup } = require('telegraf');
const { createRecent } = require('../utils/recent');
const channelsDb = require('../db/channels');
const walletsDb = require('../db/wallets');
const linksDb = require('../db/links');
const bansDb = require('../db/bans');
const adminsDb = require('../db/admins');
const subscriptionsDb = require('../db/subscriptions');
const removedMembersDb = require('../db/removedMembers');
const access = require('../services/access');
const { creditBackToWallet } = require('../services/refunds');
const { btn, btnPrimary, btnSuccess, navRow } = require('../utils/keyboards');
const { t } = require('../utils/i18n');
const { setState, getState, clearState } = require('../state');
const { basePrice, daysFor, parseDays, MIN_DAYS, MAX_DAYS } = require('../services/pricing');
const { escapeHtml, fmtDate, fmtNum } = require('../utils/format');

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

// What this user pays for `days` days (the days only matter for per-day channels).
// Admins see a special (usually much lower) test price so they can try the
// full purchase flow without spending real Stars.
function priceForUser(channel, userId, days = 1) {
  return basePrice(channel, userId, daysFor(channel, days)).base;
}

// Per-day channels: the member decides how long they want.
async function askDays(ctx, channel) {
  const userId = ctx.from.id;
  setState(userId, 'awaiting_unlock_days', { channelId: channel.id });
  return ctx.reply(t(userId, 'ask_days', { min: MIN_DAYS, max: MAX_DAYS, price: fmtNum(channel.price), examples: [7, 15, 30].filter(d => d >= MIN_DAYS && d <= MAX_DAYS).map(d => `${d} days = ${fmtNum(channel.price * d)}⭐`).join(' · ') }), {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([[btn(t(userId, 'cancel'), `view_channel_${channel.id}`)]])
  });
}

async function showUnlockConfirm(ctx, channel, days) {
  const userId = ctx.from.id;
  const price = priceForUser(channel, userId, days);
  const balance = walletsDb.getBalance(userId);
  if (balance < price) {
    return ctx.reply(
      t(userId, 'insufficient', { price: fmtNum(price), balance: fmtNum(balance), short: fmtNum(price - balance) }),
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [btnSuccess(t(userId, 'btn_recharge_now'), 'wallet_recharge')],
          navRow(`view_channel_${channel.id}`, t(userId, 'back'), t(userId, 'home'))
        ])
      }
    );
  }
  return ctx.reply(
    t(userId, 'unlock_confirm', { title: escapeHtml(channel.title), days, price: fmtNum(price), balance: fmtNum(balance), after: fmtNum(balance - price) }),
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [btnSuccess(t(userId, 'confirm'), `unlock_${channel.id}_d${days}`), btn(t(userId, 'cancel'), `view_channel_${channel.id}`)]
      ])
    }
  );
}

const recentUnlocks = createRecent(25 * 1000);

function register(bot) {
  bot.action('menu_channels', async ctx => {
    const userId = ctx.from.id;
    const list = channelsDb.listActive();
    if (list.length === 0) {
      return ctx.reply(t(userId, 'no_channels'), Markup.inlineKeyboard([navRow(null, '', t(userId, 'home'))]));
    }
    const rows = list.map(c => {
      const price = priceForUser(c, userId);
      const test = adminsDb.isAdmin(userId) && price !== c.price ? ' (test)' : '';
      return [btnPrimary(`${c.title} — ${fmtNum(price)}⭐${c.perDay && !test ? '/day' : ''}${test}`, `view_channel_${c.id}`)];
    });
    rows.push([btn(t(userId, 'home'), 'menu_main')]);
    await ctx.reply(t(userId, 'channels_title'), Markup.inlineKeyboard(rows));
  });

  bot.action(/^view_channel_(\S+)$/, async ctx => {
    const userId = ctx.from.id;
    const channel = channelsDb.getById(ctx.match[1]);
    const back = Markup.inlineKeyboard([navRow('menu_channels', t(userId, 'back'), t(userId, 'home'))]);
    if (!channel || !channel.active) return ctx.reply(t(userId, 'channel_unavailable'), back);
    const price = priceForUser(channel, userId);
    const balance = walletsDb.getBalance(userId);
    await ctx.reply(
      t(userId, 'channel_card', {
        title: escapeHtml(channel.title),
        desc: channel.description ? `${escapeHtml(channel.description)}\n\n` : '',
        price: fmtNum(price),
        unit: channel.perDay && price === channel.price ? t(userId, 'per_day_suffix') : '',
        duration: channel.perDay
          ? t(userId, 'channel_choose_days', { min: MIN_DAYS, max: MAX_DAYS })
          : (channel.durationDays ? t(userId, 'channel_duration', { days: channel.durationDays }) : ''),
        balance: fmtNum(balance)
      }),
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [btnSuccess(t(userId, channel.perDay ? 'btn_choose_days' : 'btn_unlock_channel'), channel.perDay ? `chdays_${channel.id}` : `unlock_${channel.id}`)],
          navRow('menu_channels', t(userId, 'back'), t(userId, 'home'))
        ])
      }
    );
  });

  bot.action(/^chdays_(\S+)$/, async ctx => {
    const userId = ctx.from.id;
    const channel = channelsDb.getById(ctx.match[1]);
    if (!channel || !channel.active || !channel.perDay) {
      return ctx.reply(t(userId, 'channel_unavailable'), Markup.inlineKeyboard([navRow('menu_channels', t(userId, 'back'), t(userId, 'home'))]));
    }
    await askDays(ctx, channel);
  });

  bot.on('text', async (ctx, next) => {
    const state = getState(ctx.from.id);
    if (!state || state.step !== 'awaiting_unlock_days') return next();
    const userId = ctx.from.id;
    const channel = channelsDb.getById(state.data.channelId);
    if (!channel || !channel.active) { clearState(userId); return ctx.reply(t(userId, 'channel_unavailable')); }
    const days = parseDays(ctx.message.text);
    if (!days) return ctx.reply(t(userId, 'days_invalid', { min: MIN_DAYS, max: MAX_DAYS }));
    clearState(userId);
    return showUnlockConfirm(ctx, channel, days);
  });

  bot.action(/^unlock_(\S+?)(?:_d(\d{1,3}))?$/, async ctx => {
    const userId = ctx.from.id;
    const back = Markup.inlineKeyboard([navRow('menu_channels', t(userId, 'back'), t(userId, 'home'))]);

    if (bansDb.isBanned(userId)) return ctx.reply(t(userId, 'banned'), back);

    const channel = channelsDb.getById(ctx.match[1]);
    if (!channel || !channel.active) return ctx.reply(t(userId, 'channel_unavailable'), back);

    const chosen = channel.perDay ? parseDays(ctx.match[2]) : null;
    if (channel.perDay && !chosen) return askDays(ctx, channel);
    const days = daysFor(channel, chosen);

    const repeatKey = `${userId}:${channel.id}`;
    if (recentUnlocks.has(repeatKey)) return; // same unlock just finished

    const price = priceForUser(channel, userId, days);
    const balance = walletsDb.getBalance(userId);

    if (balance < price) {
      return ctx.reply(
        t(userId, 'insufficient', { price: fmtNum(price), balance: fmtNum(balance), short: fmtNum(price - balance) }),
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [btnSuccess(t(userId, 'btn_recharge_now'), 'wallet_recharge')],
            navRow(`view_channel_${channel.id}`, t(userId, 'back'), t(userId, 'home'))
          ])
        }
      );
    }

    // Instant feedback while Telegram creates the link (can be slow).
    try { await ctx.editMessageText(t(userId, 'processing')); } catch (e) { /* not editable */ }

    let issued = null;
    let paidTxn = null;
    let receiptText = '';
    try {
      // Create the invite link FIRST. Only deduct from the wallet once we
      // know link creation actually succeeded, so a Telegram API failure
      // never charges the user for nothing.
      issued = await access.issueLink(ctx.telegram, channel, userId, { type: 'paid', price, namePrefix: 'paid' });

      const debited = walletsDb.tryDebit(userId, price, 'channel_unlock', {
        channelId: channel.id, channelTitle: channel.title, channelIds: [channel.id], days
      });
      if (!debited) {
        // Balance changed while we were talking to Telegram.
        linksDb.update(issued.record.id, { status: 'revoked' });
        access.enqueueRevoke({ chatId: channel.chatId, inviteLink: issued.invite.invite_link, linkId: issued.record.id });
        return ctx.reply(t(userId, 'insufficient', {
          price: fmtNum(price), balance: fmtNum(walletsDb.getBalance(userId)), short: fmtNum(price - walletsDb.getBalance(userId))
        }), { parse_mode: 'HTML', ...back });
      }
      paidTxn = debited.transactions[debited.transactions.length - 1];
      recentUnlocks.mark(repeatKey);

      // Paying again is how a user "renews" - always clear any earlier
      // expiry block so their fresh link actually works.
      removedMembersDb.remove(channel.id, userId);

      let expiry = t(userId, 'lifetime_line');
      if (days > 0) {
        const sub = subscriptionsDb.start(channel.id, userId, channel.chatId, issued.record.id, days, {
          purchaseTxnId: paidTxn.id, pricePaid: price
        });
        expiry = t(userId, 'expiry_line', { date: fmtDate(sub.expiresAt) });
      }

      receiptText =
        t(userId, 'channel_unlocked', { title: escapeHtml(channel.title), link: issued.invite.invite_link, expiry }) +
        t(userId, 'receipt_purchase', { id: paidTxn.id, amount: fmtNum(price), balance: fmtNum(debited.balance), date: fmtDate(new Date()) });
    } catch (err) {
      console.error('[channels] unlock failed:', err.message);
      // Anything that failed AFTER the wallet was charged is paid back exactly once.
      if (paidTxn) {
        creditBackToWallet({ key: `purchase:${paidTxn.id}`, userId, amount: price, type: 'plan_purchase_refund', reason: 'unlock failed' });
      }
      if (issued) {
        linksDb.update(issued.record.id, { status: 'revoked' });
        access.enqueueRevoke({ chatId: channel.chatId, inviteLink: issued.invite.invite_link, linkId: issued.record.id });
      }
      recentUnlocks.forget(repeatKey);
      return ctx.reply(t(userId, 'channel_unlock_failed'), back);
    }

    // The purchase is complete and stored. A failure to SEND the message must
    // not undo it - the user can still find it under "My subscriptions".
    try {
      await ctx.reply(receiptText, {
        parse_mode: 'HTML', ...NO_PREVIEW,
        ...Markup.inlineKeyboard([[btnPrimary(t(userId, 'btn_my_subs'), 'menu_subs'), btn(t(userId, 'home'), 'menu_main')]])
      });
    } catch (err) {
      console.error('[channels] could not deliver unlock message:', err.message);
    }
  });
}

module.exports = { register };
