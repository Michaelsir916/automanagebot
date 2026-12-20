const { Markup } = require('telegraf');
const adminsDb = require('../../db/admins');
const usersDb = require('../../db/users');
const subscriptionsDb = require('../../db/subscriptions');
const { setState, getState, clearState } = require('../../state');
const { btn, btnPrimary, btnSuccess, btnDanger } = require('../../utils/keyboards');
const { escapeHtml, fmtDate, timeLeft } = require('../../utils/format');
const { sleep } = require('../../utils/resilience');
const grants = require('../../services/grants');

const MAX_LIST = 10;
const MAX_NUDGES = 200;

function canGrant(ctx) {
  return adminsDb.hasPermission(ctx.from.id, 'wallet_adjust');
}

function personLabel(userId) {
  const u = usersDb.get(userId);
  if (!u) return String(userId);
  return u.username ? `@${u.username}` : (u.firstName || String(userId));
}

// One purchase (all its channels) as the same shape the lists use.
function findGroup(groupId) {
  const subs = subscriptionsDb.listByGroup(groupId);
  if (!subs.length) return null;
  const s = subs[0];
  return {
    groupId, planId: s.planId, userId: s.userId, status: s.status, expiresAt: s.expiresAt,
    channelIds: subs.map(x => x.channelId)
  };
}

function expiringGroups(hours, now = new Date()) {
  return subscriptionsDb.listActiveGroupsEndingBefore(new Date(now.getTime() + hours * 3600 * 1000), now)
    .sort((a, b) => new Date(a.expiresAt) - new Date(b.expiresAt));
}

async function showExpiring(ctx, hours) {
  const now = new Date();
  const groups = expiringGroups(hours, now);
  const shown = groups.slice(0, MAX_LIST);
  const head = `⏰ <b>Expiring in the next ${hours === 24 ? '24 hours' : '3 days'}</b> — ${groups.length}`;
  const lines = shown.map(g =>
    `• ${escapeHtml(personLabel(g.userId))} · ${escapeHtml(grants.titleOfGroup(g))} · ${timeLeft(g.expiresAt, now)} left${g.autoRenew ? ' 🔁' : ''}`);
  const rows = [];
  shown.forEach(g => {
    const row = [btnPrimary(`🔔 ${personLabel(g.userId).slice(0, 14)}`, `admin_exp_rem_${g.groupId}`)];
    if (canGrant(ctx)) row.push(btnSuccess('➕ 1 day', `admin_exp_add_${g.groupId}`));
    rows.push(row);
  });
  if (groups.length) rows.push([btnPrimary(`🔔 Remind all (${Math.min(groups.length, MAX_NUDGES)})`, `admin_exp_remall_${hours}`)]);
  rows.push([btn(hours === 24 ? '📅 Show next 3 days' : '🕐 Show next 24 hours', `admin_expiring_${hours === 24 ? 72 : 24}`)]);
  rows.push([btn('⬅️ Back', 'admin_members')]);
  const more = groups.length > shown.length ? `\n…and ${groups.length - shown.length} more.` : '';
  return ctx.reply(`${head}\n\n${lines.length ? lines.join('\n') : 'Nobody is expiring in this window. 🎉'}${more}`, {
    parse_mode: 'HTML', ...Markup.inlineKeyboard(rows)
  });
}

function register(bot) {
  // ---------- Expiring soon ----------
  bot.action(/^admin_expiring(?:_(24|72))?$/, async ctx => {
    await ctx.answerCbQuery();
    if (!adminsDb.isAdmin(ctx.from.id)) return;
    await showExpiring(ctx, Number(ctx.match[1]) || 24);
  });

  bot.action(/^admin_exp_rem_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!adminsDb.isAdmin(ctx.from.id)) return;
    const group = findGroup(ctx.match[1]);
    if (!group) return ctx.reply('Subscription not found.');
    const ok = await grants.nudgeGroup(ctx.telegram, group);
    await ctx.reply(ok ? `🔔 Reminder sent to ${escapeHtml(personLabel(group.userId))}.` : '⚠️ Could not message this user (they may have blocked the bot).', { parse_mode: 'HTML' });
  });

  bot.action(/^admin_exp_add_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!canGrant(ctx)) return;
    const group = findGroup(ctx.match[1]);
    if (!group) return ctx.reply('Subscription not found.');
    const res = await grants.grantOne(ctx.telegram, ctx.from.id, group, 1, 'Admin extension');
    await ctx.reply(res ? `✅ +1 day for ${escapeHtml(personLabel(group.userId))}. New expiry: ${fmtDate(res.newExpiry)}` : 'That subscription is no longer active.', { parse_mode: 'HTML' });
  });

  bot.action(/^admin_exp_remall_(24|72)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!adminsDb.isAdmin(ctx.from.id)) return;
    const groups = expiringGroups(Number(ctx.match[1])).slice(0, MAX_NUDGES);
    await ctx.reply(`🔔 Sending ${groups.length} reminder(s)…`);
    let sent = 0;
    for (const g of groups) {
      if (await grants.nudgeGroup(ctx.telegram, g)) sent++;
      await sleep(60);
    }
    await ctx.reply(`✅ Reminders sent: ${sent}/${groups.length}.`);
  });

  // ---------- Give / take days for one member ----------
  bot.action(/^admin_ugrant_(\d+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!canGrant(ctx)) return;
    const userId = ctx.match[1];
    const now = new Date();
    const groups = subscriptionsDb.listGroupsByUser(userId).filter(g => g.status === 'active' && new Date(g.expiresAt) > now);
    if (!groups.length) {
      return ctx.reply('This member has no active subscription.', Markup.inlineKeyboard([[btn('⬅️ Back', `admin_u_${userId}`)]]));
    }
    const rows = groups.map(g => [btnPrimary(`${grants.titleOfGroup(g)} — ${timeLeft(g.expiresAt, now)} left`, `admin_ggrant_${g.groupId}`)]);
    rows.push([btn('⬅️ Back', `admin_u_${userId}`)]);
    await ctx.reply('🎁 Pick the subscription to change:', Markup.inlineKeyboard(rows));
  });

  bot.action(/^admin_ggrant_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!canGrant(ctx)) return;
    const group = findGroup(ctx.match[1]);
    if (!group) return ctx.reply('Subscription not found.');
    setState(ctx.from.id, 'admin_grant_days', { groupId: group.groupId });
    await ctx.reply('Send the number of days: <code>3</code> adds 3 days, <code>-2</code> removes 2 days (max 365).', { parse_mode: 'HTML' });
  });

  // ---------- +N days for everyone ----------
  bot.action('admin_bulk_grant', async ctx => {
    await ctx.answerCbQuery();
    if (!canGrant(ctx)) return;
    setState(ctx.from.id, 'admin_bulk_days');
    await ctx.reply('🎁 How many days should EVERY active member get? Send a whole number from 1 to 30.');
  });

  bot.action('admin_bulk_yes', async ctx => {
    await ctx.answerCbQuery();
    if (!canGrant(ctx)) return;
    const state = getState(ctx.from.id);
    if (!state || state.step !== 'admin_bulk_confirm') return ctx.reply('This request expired. Start again from Members.');
    clearState(ctx.from.id);
    await ctx.reply('⏳ Adding days and notifying members…');
    const done = await grants.grantAll(ctx.telegram, ctx.from.id, state.data.days, state.data.reason);
    await ctx.reply(`✅ Done: +${state.data.days} day(s) added to ${done} active subscription(s).`);
  });

  bot.action('admin_bulk_no', async ctx => {
    await ctx.answerCbQuery();
    clearState(ctx.from.id);
    await ctx.reply('Cancelled. Nothing was changed.');
  });

  // ---------- Text steps ----------
  bot.on('text', async (ctx, next) => {
    const state = getState(ctx.from.id);
    if (!state || !canGrant(ctx)) return next();
    const text = ctx.message.text.trim();

    if (state.step === 'admin_grant_days') {
      const days = /^[+-]?\d{1,3}$/.test(text) ? Number(text) : 0;
      if (!days || Math.abs(days) > 365) return ctx.reply('⚠️ Send a whole number other than 0, up to 365 (use a minus sign to remove days).');
      setState(ctx.from.id, 'admin_grant_reason', { groupId: state.data.groupId, days });
      return ctx.reply(`Reason for ${days > 0 ? 'adding' : 'removing'} ${Math.abs(days)} day(s)? (the member will see it)`);
    }

    if (state.step === 'admin_grant_reason') {
      if (text.length < 3 || text.length > 200) return ctx.reply('⚠️ Please write a short reason (3-200 characters).');
      clearState(ctx.from.id);
      const group = findGroup(state.data.groupId);
      if (!group) return ctx.reply('Subscription not found.');
      const res = await grants.grantOne(ctx.telegram, ctx.from.id, group, state.data.days, text);
      return ctx.reply(res
        ? `✅ Done. ${escapeHtml(personLabel(group.userId))} now expires ${fmtDate(res.newExpiry)} (${res.left} left). They were notified.`
        : 'That subscription is no longer active.', { parse_mode: 'HTML' });
    }

    if (state.step === 'admin_bulk_days') {
      const days = /^\d{1,2}$/.test(text) ? Number(text) : 0;
      if (days < 1 || days > 30) return ctx.reply('⚠️ Send a whole number from 1 to 30.');
      setState(ctx.from.id, 'admin_bulk_reason', { days });
      return ctx.reply('Reason? (every member will see it, e.g. "Channel was down yesterday")');
    }

    if (state.step === 'admin_bulk_reason') {
      if (text.length < 3 || text.length > 200) return ctx.reply('⚠️ Please write a short reason (3-200 characters).');
      const count = grants.activeGroups().length;
      setState(ctx.from.id, 'admin_bulk_confirm', { days: state.data.days, reason: text });
      return ctx.reply(
        `🎁 Add <b>${state.data.days} day(s)</b> to <b>${count}</b> active subscription(s)?\nReason: ${escapeHtml(text)}`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[btnSuccess('✅ Yes, add days', 'admin_bulk_yes'), btnDanger('❌ Cancel', 'admin_bulk_no')]]) }
      );
    }

    return next();
  });
}

module.exports = { register, findGroup, expiringGroups };
