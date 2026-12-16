const payDb = require('../db/channelPay');
const channelsDb = require('../db/channels');
const config = require('../config');
const { genId } = require('../utils/ids');
const { creditRecharge } = require('./rewards');
const { MAX_STARS_PER_INVOICE } = require('./payments');
const { notifyAdmins, sendToUser } = require('../utils/notify');
const { errText, isTransient } = require('../utils/resilience');
const { userTag } = require('../utils/format');
const { t } = require('../utils/i18n');

// How wallet top-ups through a payment channel work:
//   1. The user picks an amount. We make a Telegram Stars SUBSCRIPTION invite
//      link for exactly that amount (1 month is the only period Telegram allows).
//   2. The user pays through that link and joins the channel. The Stars go to
//      the channel's own balance, not to the bot.
//   3. Telegram tells us who joined through which link (chat_member update).
//      That is our proof of payment: the wallet is credited with the link's amount.
//   4. Telegram renews the subscription every 30 days and tells the bot nothing.
//      So once a period is over we look whether the user is still in the channel
//      (Telegram removes people whose subscription ended) and credit the next month.
const PERIOD_SECONDS = 30 * 24 * 60 * 60; // the only period Telegram accepts
const PERIOD_MS = PERIOD_SECONDS * 1000;
const LINK_REUSE_MS = 12 * 60 * 60 * 1000; // hand out the same unused link again within 12 h
const LINK_MAX_AGE_MS = 24 * 60 * 60 * 1000; // unused links are revoked after 24 h
const MAX_CYCLES_PER_RUN = 12;

const graceMs = () => Math.max(0, Number(config.CHANNEL_SUB_GRACE_HOURS)) * 60 * 60 * 1000;
const iso = ms => new Date(ms).toISOString();

// ---------- bot permission check for a payment channel ----------
// Only "invite users" is needed: links are made, nobody is removed by the bot.
async function checkPayChannelBot(telegram, chatId) {
  try {
    const me = await telegram.getMe();
    const chat = await telegram.getChat(chatId);
    const member = await telegram.getChatMember(chatId, me.id);
    const missing = [];
    if (chat.type !== 'channel') missing.push('This chat is not a channel (Stars subscriptions need a channel)');
    if (member.status !== 'administrator' && member.status !== 'creator') {
      missing.push('Bot is not an administrator');
    } else if (member.status === 'administrator' && !member.can_invite_users) {
      missing.push('Invite users via link');
    }
    return { ok: missing.length === 0, title: chat.title || '', type: chat.type, missing };
  } catch (err) {
    return { ok: false, error: errText(err), missing: [] };
  }
}

// ---------- links ----------
// Chooses a channel where this user has no running subscription: one user can
// hold only one subscription per channel, so a second top-up needs another channel.
function pickChannel(userId) {
  const active = payDb.listActiveChannels();
  if (active.length === 0) return { reason: 'none' };
  const free = active.find(c => !payDb.findActiveSub(userId, c.chatId));
  if (!free) return { reason: 'busy' };
  return { channel: free };
}

async function createRechargeLink(telegram, userId, stars, now = Date.now()) {
  if (!Number.isInteger(stars) || stars < 1 || stars > MAX_STARS_PER_INVOICE) return { status: 'invalid' };
  const picked = pickChannel(userId);
  if (!picked.channel) return { status: picked.reason };
  const channel = picked.channel;

  const reusable = payDb.findReusableLink(userId, channel.id, stars, iso(now - LINK_REUSE_MS));
  if (reusable) return { status: 'ok', link: reusable, channel, reused: true };

  const created = await telegram.callApi('createChatSubscriptionInviteLink', {
    chat_id: channel.chatId,
    name: `u${userId} ${stars}`.slice(0, 32),
    subscription_period: PERIOD_SECONDS,
    subscription_price: stars
  });
  if (!created || !created.invite_link) throw new Error('Telegram returned no invite link');

  const link = payDb.addLink({
    id: genId('pl'), channelId: channel.id, chatId: String(channel.chatId), userId: String(userId),
    inviteLink: created.invite_link, stars, status: 'pending', createdAt: iso(now)
  });
  return { status: 'ok', link, channel, reused: false };
}

// Unused links must not pile up. Links that were paid through are never revoked.
async function sweepStaleLinks(telegram, now = Date.now()) {
  let revoked = 0;
  for (const link of payDb.listPendingLinksOlderThan(iso(now - LINK_MAX_AGE_MS))) {
    try {
      await telegram.revokeChatInviteLink(link.chatId, link.inviteLink);
    } catch (err) {
      if (isTransient(err)) continue; // try again next sweep
      // Already gone, or the bot lost access: nothing more to revoke.
    }
    payDb.updateLink(link.id, { status: 'revoked', revokedAt: iso(now) });
    revoked += 1;
  }
  return revoked;
}

// ---------- crediting ----------
const inFlight = new Set();

// Credits one month. Safe to call again for the same key: the ledger row is
// unique and the wallet transaction carries the same key.
async function creditCycle(telegram, sub, cycle) {
  const key = `${sub.id}:${cycle}`;
  if (inFlight.has(key)) return { status: 'busy' };
  inFlight.add(key);
  try {
    const { credit } = payDb.beginCredit({
      key, userId: sub.userId, subId: sub.id, channelId: sub.channelId, stars: sub.stars, cycle
    });
    if (credit.status === 'credited') return { status: 'duplicate' };
    await finishCredit(telegram, credit);
    return { status: 'credited' };
  } finally {
    inFlight.delete(key);
  }
}

async function finishCredit(telegram, credit) {
  await creditRecharge(telegram, credit.userId, credit.stars, {
    type: 'channel_recharge',
    meta: { channelPayKey: credit.key, payChannelId: credit.channelId, subId: credit.subId, cycle: credit.cycle }
  });
  payDb.markCredited(credit.key);
}

// Finishes ledger rows that were recorded but not credited (crash in between).
async function reconcileCredits(telegram, { minAgeMs = 60 * 1000, now = Date.now() } = {}) {
  let fixed = 0;
  for (const credit of payDb.listCreditsByStatus('received', iso(now - minAgeMs))) {
    if (inFlight.has(credit.key)) continue;
    inFlight.add(credit.key);
    try {
      await finishCredit(telegram, credit);
      fixed += 1;
    } catch (err) {
      console.error(`[channelPay] could not finish credit ${credit.key}:`, errText(err));
    } finally {
      inFlight.delete(credit.key);
    }
  }
  return fixed;
}

// ---------- join detection ----------
// Called from the chat_member handler for every update in a payment channel.
async function onMemberUpdate(telegram, update, now = Date.now()) {
  const chatId = String(update.chat.id);
  const channel = payDb.getChannelByChatId(chatId);
  if (!channel) return { status: 'not_pay_channel' };

  const oldStatus = update.old_chat_member.status;
  const newStatus = update.new_chat_member.status;
  const joined = newStatus === 'member' && oldStatus !== 'member';
  if (!joined) return { status: 'ignored' };

  const user = update.new_chat_member.user;
  const userId = String(user.id);
  const used = update.invite_link || null;
  const link = used && used.invite_link ? payDb.findLinkByInvite(chatId, used.invite_link) : null;
  if (!link) return { status: 'no_payment_link' }; // joined some other way, nothing was paid through us

  // Telegram reports the price the user actually paid; it must match what we asked for.
  if (used.subscription_price !== undefined && Number(used.subscription_price) !== Number(link.stars)) {
    await notifyAdmins(telegram,
      `⚠️ <b>Payment channel price mismatch</b>\n\nChannel: ${channel.title}\nUser: ${userTag(user)} (id: ${userId})\n` +
      `Link price: ${link.stars}⭐, Telegram says: ${used.subscription_price}⭐\nNothing was credited.`);
    return { status: 'price_mismatch' };
  }

  // Rejoining while the subscription still runs is not a new payment.
  const running = payDb.findActiveSub(userId, chatId);
  if (running) return { status: 'already_active', sub: running };

  const sub = {
    id: genId('cs'), userId, channelId: channel.id, chatId, linkId: link.id, stars: link.stars,
    status: 'active', cycles: 1, startedAt: iso(now), nextCheckAt: iso(now + PERIOD_MS + graceMs())
  };
  const credit = {
    key: `${sub.id}:1`, userId, subId: sub.id, channelId: channel.id, stars: sub.stars, cycle: 1
  };
  payDb.createSubWithCredit(sub, credit);
  payDb.updateLink(link.id, { status: 'used', lastUsedBy: userId, lastUsedAt: iso(now) });

  const result = await creditCycle(telegram, sub, 1);
  try {
    await notifyAdmins(telegram,
      `💳 <b>Wallet top-up via payment channel</b>\n\nChannel: ${channel.title}\nUser: ${userTag(user)} (id: ${userId})\nAmount: ${sub.stars}⭐ / month`);
  } catch (e) { /* admin notice is best effort */ }
  return { status: result.status === 'credited' ? 'credited' : result.status, sub };
}

// ---------- monthly renewals ----------
const MEMBER_STATUSES = new Set(['member', 'administrator', 'creator']);

async function isStillMember(telegram, chatId, userId) {
  const m = await telegram.getChatMember(chatId, userId);
  return MEMBER_STATUSES.has(m.status) || (m.status === 'restricted' && m.is_member === true);
}

// For every subscription whose month is over: still in the channel means
// Telegram charged the renewal, so the wallet gets the next month. Gone means
// it ended. If the answer cannot be had (Telegram down, bot lost access) the
// subscription is left alone and asked again on the next run.
async function processRenewals(telegram, now = Date.now()) {
  let credited = 0;
  let ended = 0;
  for (const sub of payDb.listDueSubs(iso(now))) {
    let member;
    try {
      member = await isStillMember(telegram, sub.chatId, sub.userId);
    } catch (err) {
      const desc = errText(err);
      if (!isTransient(err) && /user not found|participant_id_invalid|USER_NOT_PARTICIPANT/i.test(desc)) {
        member = false;
      } else {
        console.warn(`[channelPay] cannot check ${sub.userId} in ${sub.chatId}: ${desc.slice(0, 120)}`);
        continue;
      }
    }

    if (!member) {
      payDb.updateSub(sub.id, { status: 'ended', endedAt: iso(now) });
      ended += 1;
      await sendToUser(telegram, sub.userId, t(sub.userId, 'chpay_ended', { stars: sub.stars }));
      continue;
    }

    let current = sub;
    let loops = 0;
    while (Date.parse(current.nextCheckAt) <= now && loops < MAX_CYCLES_PER_RUN) {
      const cycle = current.cycles + 1;
      await creditCycle(telegram, current, cycle);
      current = payDb.updateSub(current.id, {
        cycles: cycle, nextCheckAt: iso(Date.parse(current.nextCheckAt) + PERIOD_MS)
      });
      credited += 1;
      loops += 1;
    }
  }
  return { credited, ended };
}

// A payment channel must never double as a selling channel: the member guard
// would treat paying users as unauthorized joins.
function isSellingChannel(chatId) {
  return !!channelsDb.getByChatId(chatId);
}

module.exports = {
  PERIOD_SECONDS, PERIOD_MS,
  checkPayChannelBot, pickChannel, createRechargeLink, sweepStaleLinks,
  creditCycle, reconcileCredits, onMemberUpdate, processRenewals, isSellingChannel
};
