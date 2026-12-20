const subscriptionsDb = require('../db/subscriptions');
const plansDb = require('../db/plans');
const channelsDb = require('../db/channels');
const auditDb = require('../db/audit');
const { Markup } = require('telegraf');
const { t } = require('../utils/i18n');
const { btnSuccess } = require('../utils/keyboards');
const { sendToUser } = require('../utils/notify');
const { escapeHtml, fmtDate, timeLeft } = require('../utils/format');
const { sleep } = require('../utils/resilience');

const DAY_MS = 24 * 60 * 60 * 1000;
const FAR_FUTURE_MS = 20 * 365 * DAY_MS;

function titleOfGroup(group) {
  const plan = group.planId ? plansDb.getById(group.planId) : null;
  if (plan) return plan.title;
  const ch = group.channelIds && group.channelIds[0] ? channelsDb.getById(group.channelIds[0]) : null;
  return ch ? ch.title : '-';
}

// Moves every active member of one purchase by `days` (negative = remove).
// Removing never goes back past "now" (the expiry sweep then ends it).
// Adding starts a fresh reminder cycle. Returns the changed subscriptions.
function grantToGroup(groupId, days, now = new Date()) {
  return subscriptionsDb.updateGroup(groupId, true, s => {
    const current = new Date(s.expiresAt);
    const base = days > 0 && current < now ? now : current;
    let next = new Date(base.getTime() + days * DAY_MS);
    if (next < now) next = now;
    s.expiresAt = next.toISOString();
    if (days > 0) s.flags = {};
  });
}

// Every purchase that is active right now (optionally only one plan).
function activeGroups(planId = null, now = new Date()) {
  return subscriptionsDb.listActiveGroupsEndingBefore(new Date(now.getTime() + FAR_FUTURE_MS), now)
    .filter(g => !planId || g.planId === planId);
}

async function notifyGrant(telegram, group, days, reason, newExpiry) {
  const key = days > 0 ? 'grant_added' : 'grant_removed';
  return sendToUser(telegram, group.userId, t(group.userId, key, {
    title: escapeHtml(titleOfGroup(group)), days: Math.abs(days), reason: escapeHtml(reason), date: fmtDate(newExpiry)
  }));
}

// Admin gives or takes days for one member's purchase.
async function grantOne(telegram, adminId, group, days, reason) {
  const touched = grantToGroup(group.groupId, days);
  if (!touched.length) return null;
  const newExpiry = touched[0].expiresAt;
  auditDb.add(adminId, 'grant', `${days > 0 ? '+' : ''}${days}d to ${group.userId} (${titleOfGroup(group)}): ${reason}`);
  await notifyGrant(telegram, group, days, reason, newExpiry);
  return { newExpiry, left: timeLeft(newExpiry) };
}

// "+N days for everyone" (e.g. after a channel outage). Positive days only.
async function grantAll(telegram, adminId, days, reason, planId = null) {
  const groups = activeGroups(planId);
  let done = 0;
  for (const g of groups) {
    const touched = grantToGroup(g.groupId, days);
    if (!touched.length) continue;
    done++;
    await notifyGrant(telegram, g, days, reason, touched[0].expiresAt);
    await sleep(60);
  }
  auditDb.add(adminId, 'grant', `bulk +${days}d to ${done} subscription(s): ${reason}`);
  return done;
}

// A gentle "your plan ends soon" nudge sent by an admin.
async function nudgeGroup(telegram, group) {
  return sendToUser(
    telegram, group.userId,
    t(group.userId, 'expiry_nudge', { title: escapeHtml(titleOfGroup(group)), left: timeLeft(group.expiresAt) }),
    { ...Markup.inlineKeyboard([[btnSuccess(t(group.userId, 'btn_renew_now'), 'menu_plans')]]) }
  );
}

module.exports = { grantToGroup, grantOne, grantAll, activeGroups, nudgeGroup, titleOfGroup, DAY_MS };
