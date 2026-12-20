const { q, tx } = require('./sqlite');
const { genId } = require('../utils/ids');

const DAY_MS = 24 * 60 * 60 * 1000;

// One subscription per (channelId, userId) at a time. Re-subscribing
// overwrites the previous record for that pair with a fresh expiry.
function key(channelId, userId) {
  return `${channelId}:${userId}`;
}

function put(sub, k = key(sub.channelId, sub.userId)) {
  q(`INSERT INTO subscriptions(key, group_id, user_id, plan_id, status, expires_at, auto_renew, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET group_id = excluded.group_id, user_id = excluded.user_id,
       plan_id = excluded.plan_id, status = excluded.status, expires_at = excluded.expires_at,
       auto_renew = excluded.auto_renew, data = excluded.data`)
    .run(k, sub.groupId || null, String(sub.userId), sub.planId || null, sub.status || null,
      sub.expiresAt || null, sub.autoRenew ? 1 : 0, JSON.stringify(sub));
}

const parse = row => (row ? JSON.parse(row.data) : null);
const parseAll = rows => rows.map(parse);

// opts:
//   groupId  - shared id linking every channel of a bundle purchase together
//              (defaults to a fresh id, i.e. a "group of one")
//   planId   - the plans.js plan this came from, if any (null for the old
//              per-channel quick-unlock flow)
function start(channelId, userId, chatId, linkId, durationDays, opts = {}) {
  const now = new Date();
  const sub = {
    id: genId('sub'),
    groupId: opts.groupId || genId('subgrp'),
    planId: opts.planId || null,
    channelId,
    userId: String(userId),
    chatId,
    linkId,
    autoRenew: false,
    flags: {},
    // The wallet transaction that paid for this purchase (shared by every
    // channel of a bundle) - ties the entitlements back to ONE payment.
    purchaseTxnId: opts.purchaseTxnId || null,
    pricePaid: opts.pricePaid === undefined ? null : opts.pricePaid,
    startedAt: now.toISOString(),
    periodDays: durationDays, // what the member bought; auto-renew and reminders use it
    expiresAt: new Date(now.getTime() + durationDays * DAY_MS).toISOString(),
    status: 'active'
  };
  put(sub);
  return sub;
}

// Start every channel of a bundle purchase at once, all sharing one groupId
// and the same expiry - this is what makes them expire/kick together.
// entries: [{ channelId, chatId, linkId }, ...]
function startGroup(entries, userId, durationDays, planId, opts = {}) {
  const groupId = genId('subgrp');
  return tx(() => entries.map(e => start(e.channelId, userId, e.chatId, e.linkId, durationDays, {
    groupId, planId, purchaseTxnId: opts.purchaseTxnId, pricePaid: opts.pricePaid
  })));
}

function get(channelId, userId) {
  return parse(q('SELECT data FROM subscriptions WHERE key = ?').get(key(channelId, userId)));
}

function listByGroup(groupId) {
  return parseAll(q('SELECT data FROM subscriptions WHERE group_id = ? ORDER BY seq').all(groupId));
}

function listByUser(userId) {
  return parseAll(q('SELECT data FROM subscriptions WHERE user_id = ? ORDER BY seq').all(String(userId)));
}

function listAll() {
  return parseAll(q('SELECT data FROM subscriptions ORDER BY seq').all());
}

// Applies mutate(sub) to every member of a group (optionally only active
// ones) in one transaction and returns the changed subscriptions.
function updateGroup(groupId, activeOnly, mutate) {
  return tx(() => listByGroup(groupId)
    .filter(s => !activeOnly || s.status === 'active')
    .map(s => { mutate(s); put(s); return s; }));
}

// Mark every active member of a group as revoked (admin action / refund policy).
function revokeGroup(groupId) {
  const revokedAt = new Date().toISOString();
  return updateGroup(groupId, true, s => { s.status = 'revoked'; s.revokedAt = revokedAt; });
}

function markExpired(channelId, userId) {
  const s = get(channelId, userId);
  if (!s) return null;
  s.status = 'expired';
  put(s);
  return s;
}

// All subscriptions still marked "active" whose expiry has passed -
// this is what the background sweep job acts on.
function listActiveExpired(now = new Date()) {
  return parseAll(q("SELECT data FROM subscriptions WHERE status = 'active' AND expires_at <= ? ORDER BY seq").all(now.toISOString()));
}

function setAutoRenew(channelId, userId, enabled) {
  const s = get(channelId, userId);
  if (!s) return null;
  s.autoRenew = enabled;
  put(s);
  return s;
}

// Flip auto-renew for every channel in a bundle at once, since it's one
// purchase/one toggle from the user's point of view.
function setGroupAutoRenew(groupId, enabled) {
  return updateGroup(groupId, false, s => { s.autoRenew = enabled; });
}

// Push every still-active member of a group's expiry forward by
// durationDays (from whichever is later: current expiry or now) - used by
// the auto-renew job right after a successful wallet charge.
function renewGroup(groupId, durationDays) {
  const now = new Date();
  return updateGroup(groupId, true, s => {
    const base = new Date(s.expiresAt) > now ? new Date(s.expiresAt) : now;
    s.expiresAt = new Date(base.getTime() + durationDays * DAY_MS).toISOString();
    s.periodDays = durationDays;
    s.flags = {}; // new period -> reminders may fire again
  });
}

// Mark a one-time notification as sent for every member of a group
// (e.g. 'remind_3', 'remind_1', 'winback_3', 'winback_7').
function setGroupFlag(groupId, flag, value = true) {
  updateGroup(groupId, false, s => { s.flags = s.flags || {}; s.flags[flag] = value; });
}

// One row per distinct group that has auto-renew on and is due to expire
// within windowMs - what the auto-renew job scans on every tick.
function listGroupsDueForRenewal(windowMs, now = new Date()) {
  const rows = parseAll(q("SELECT data FROM subscriptions WHERE status = 'active' AND auto_renew = 1 AND expires_at <= ? ORDER BY seq")
    .all(new Date(now.getTime() + windowMs).toISOString()));
  const seen = new Map();
  rows.forEach(s => {
    if (!seen.has(s.groupId)) {
      seen.set(s.groupId, { groupId: s.groupId, planId: s.planId, userId: s.userId, expiresAt: s.expiresAt, periodDays: s.periodDays });
    }
  });
  return Array.from(seen.values());
}

// Distinct groups (one row per purchase) with their members' common info.
function toGroups(subs) {
  const seen = new Map();
  subs.forEach(s => {
    if (!seen.has(s.groupId)) {
      seen.set(s.groupId, {
        groupId: s.groupId, planId: s.planId, userId: s.userId,
        status: s.status, autoRenew: !!s.autoRenew, expiresAt: s.expiresAt, periodDays: s.periodDays,
        flags: s.flags || {}, channelIds: [s.channelId]
      });
    } else {
      seen.get(s.groupId).channelIds.push(s.channelId);
    }
  });
  return Array.from(seen.values());
}

function listGroupsByUser(userId) {
  return toGroups(listByUser(userId));
}

// Active groups whose expiry falls in (now, until]: what expiry reminders need.
function listActiveGroupsEndingBefore(until, now = new Date()) {
  return toGroups(parseAll(q("SELECT data FROM subscriptions WHERE status = 'active' AND expires_at > ? AND expires_at <= ? ORDER BY seq")
    .all(now.toISOString(), until.toISOString())));
}

// Expired groups whose expiry falls in [from, to]: what win-back messages need.
function listExpiredGroupsBetween(from, to) {
  return toGroups(parseAll(q("SELECT data FROM subscriptions WHERE status = 'expired' AND expires_at >= ? AND expires_at <= ? ORDER BY seq")
    .all(from.toISOString(), to.toISOString())));
}

function hasActive(userId, now = new Date()) {
  return !!q("SELECT 1 FROM subscriptions WHERE user_id = ? AND status = 'active' AND expires_at > ? LIMIT 1")
    .get(String(userId), now.toISOString());
}

// The user's currently ACTIVE purchase of this exact plan, if any - lets a
// repeat purchase extend it instead of creating a duplicate that would
// overwrite the remaining days.
function findActiveGroupByPlan(userId, planId) {
  const now = new Date();
  const subs = parseAll(q('SELECT data FROM subscriptions WHERE user_id = ? AND plan_id = ? ORDER BY seq').all(String(userId), planId));
  return toGroups(subs).find(g => g.status === 'active' && new Date(g.expiresAt) > now) || null;
}

// Distinct users with a live subscription, optionally only those expiring within withinMs.
function countActiveUsers(now = new Date(), withinMs = null) {
  const until = withinMs === null ? '9999-12-31T23:59:59.999Z' : new Date(now.getTime() + withinMs).toISOString();
  return q("SELECT COUNT(DISTINCT user_id) AS n FROM subscriptions WHERE status = 'active' AND expires_at > ? AND expires_at <= ?")
    .get(now.toISOString(), until).n;
}

// Has this user EVER held this plan (any status)? Used for renewal discount.
function hasHadPlan(userId, planId) {
  return !!q('SELECT 1 FROM subscriptions WHERE user_id = ? AND plan_id = ? LIMIT 1').get(String(userId), planId);
}

function importLegacy(data) {
  q('DELETE FROM subscriptions').run();
  for (const [k, s] of Object.entries(data.subscriptions || {})) put(s, k);
}

function exportLegacy() {
  const out = {};
  q('SELECT key, data FROM subscriptions ORDER BY seq').all().forEach(r => { out[r.key] = JSON.parse(r.data); });
  return { subscriptions: out };
}

module.exports = {
  importLegacy, exportLegacy,
  start, startGroup, get, markExpired, listActiveExpired, listByUser,
  listByGroup, setAutoRenew, setGroupAutoRenew, renewGroup, listGroupsDueForRenewal,
  listAll, countActiveUsers, setGroupFlag, listGroupsByUser, listActiveGroupsEndingBefore, listExpiredGroupsBetween, hasActive, findActiveGroupByPlan, hasHadPlan, revokeGroup, updateGroup
};
