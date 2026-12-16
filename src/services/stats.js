const walletsDb = require('../db/wallets');
const usersDb = require('../db/users');
const subscriptionsDb = require('../db/subscriptions');
const manualDb = require('../db/manualPayments');
const paymentsDb = require('../db/payments');
const refundsDb = require('../db/refunds');
const plansDb = require('../db/plans');
const channelsDb = require('../db/channels');
const ticketsDb = require('../db/tickets');
const { dayKey } = require('../utils/format');
const { q } = require('../db/sqlite');

const SPEND_TYPES = new Set(['plan_purchase', 'channel_unlock', 'plan_renew', 'plan_auto_renew']);
const RENEWAL_TYPES = new Set(['plan_renew', 'plan_auto_renew']);
const WALLET_REFUND_TYPES = new Set(['refund', 'plan_purchase_refund']);

// ---------------------------------------------------------------------------
// Metric definitions (also in docs/METRICS.md). Money sources are never mixed:
//
//  starsGross      Telegram Stars actually received: payments in status
//                  credited/refunded, by payment date.
//  starsRefunded   Stars returned to payers via Telegram (refund ledger,
//                  kind "stars", completed), by refund date.
//  starsNet        starsGross - starsRefunded (cash-flow view for the period).
//  channelCredited  Wallet credit from payment-channel subscriptions. The Stars sit in the channel's balance.
//  upiCredited     Wallet credit from approved UPI payments. NOT Stars revenue.
//  bonusGiven /    Wallet credits the shop gave away. Not revenue.
//  referralPaid
//  planSales       Wallet value spent on plans (new purchases + renewals).
//  walletRefunds   Wallet value credited back (failed delivery, link misuse).
//  planSalesNet    planSales - walletRefunds.
//  byPlan          planSalesNet-style totals per plan title (one row per purchase).
//  byChannel       Each purchase's price is split EQUALLY across the channels
//                  the plan contained at purchase time, so a 3-channel bundle
//                  is counted once in total, never once per channel.
// ---------------------------------------------------------------------------

// The last N calendar days (shop timezone) as a Set of YYYY-MM-DD keys.
function lastDays(n, now = new Date()) {
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(dayKey(new Date(now.getTime() - i * 24 * 60 * 60 * 1000)));
  return keys;
}

// Split an amount over channels in whole cents; any remainder goes to the
// first channels so the parts always add up exactly to the amount.
function allocateAcrossChannels(amount, channelIds) {
  if (!channelIds.length) return [];
  const cents = Math.round(amount * 100);
  const base = Math.floor(cents / channelIds.length);
  let rest = cents - base * channelIds.length;
  return channelIds.map(id => {
    const extra = rest > 0 ? 1 : 0;
    rest -= extra;
    return [id, (base + extra) / 100];
  });
}

function channelsOfTxn(x) {
  if (Array.isArray(x.channelIds) && x.channelIds.length) return x.channelIds;
  if (x.channelId) return [x.channelId];
  if (x.planId) {
    const plan = plansDb.getById(x.planId);
    if (plan && plan.channelIds && plan.channelIds.length) return plan.channelIds;
  }
  return [];
}

// days = number of days back (1 = today only). days = 0 / null -> all time.
function summary(days, now = new Date()) {
  const keys = days ? new Set(lastDays(days, now)) : null;
  const inRange = iso => !keys || keys.has(dayKey(iso));

  const out = {
    starsGross: 0, starsCount: 0, starsRefunded: 0, starsRefundCount: 0, starsNet: 0,
    channelCredited: 0, channelCount: 0, upiCredited: 0, upiCount: 0, bonusGiven: 0, referralPaid: 0,
    planSales: 0, newPurchases: 0, renewals: 0, walletRefunds: 0, planSalesNet: 0,
    newUsers: 0, byPlan: new Map(), byChannel: new Map(), byDay: new Map()
  };
  const addDay = (day, v) => out.byDay.set(day, Math.round(((out.byDay.get(day) || 0) + v) * 100) / 100);

  // Coarse SQL pre-filter (one day of slack for time zones); inRange stays the exact check.
  const since = days ? new Date(now.getTime() - (days + 1) * 24 * 60 * 60 * 1000).toISOString() : null;

  for (const p of paymentsDb.listSince(since)) {
    const st = paymentsDb.statusOf(p);
    if (st !== 'credited' && st !== 'refunded' && st !== 'refunding') continue;
    if (!inRange(p.date)) continue;
    out.starsGross += p.stars; out.starsCount += 1;
    addDay(dayKey(p.date), p.stars);
  }
  for (const r of refundsDb.listCompleted(since)) {
    if (r.kind !== 'stars' || !r.completedAt || !inRange(r.completedAt)) continue;
    out.starsRefunded += r.stars; out.starsRefundCount += 1;
    addDay(dayKey(r.completedAt), -r.stars);
  }

  for (const x of walletsDb.listTxnsSince(since)) {
    if (!inRange(x.date)) continue;
    if (x.type === 'channel_recharge') {
      out.channelCredited += x.amount; out.channelCount += 1;
    } else if (x.type === 'upi_recharge') {
      out.upiCredited += x.amount; out.upiCount += 1;
    } else if (x.type === 'bonus') {
      out.bonusGiven += x.amount;
    } else if (x.type === 'referral_reward') {
      out.referralPaid += x.amount;
    } else if (SPEND_TYPES.has(x.type)) {
      const amt = -x.amount;
      out.planSales += amt;
      if (RENEWAL_TYPES.has(x.type)) out.renewals += 1; else out.newPurchases += 1;
      const name = x.planTitle || x.channelTitle || 'Unknown';
      const cur = out.byPlan.get(name) || { n: 0, stars: 0 };
      cur.n += 1; cur.stars += amt;
      out.byPlan.set(name, cur);
      const chs = channelsOfTxn(x);
      const parts = chs.length ? allocateAcrossChannels(amt, chs) : [['unknown', amt]];
      for (const [id, v] of parts) out.byChannel.set(id, Math.round(((out.byChannel.get(id) || 0) + v) * 100) / 100);
    } else if (WALLET_REFUND_TYPES.has(x.type)) {
      out.walletRefunds += x.amount;
    }
  }

  out.starsNet = out.starsGross - out.starsRefunded;
  out.planSalesNet = out.planSales - out.walletRefunds;
  out.newUsers = usersDb.joinedSince(since).filter(inRange).length;
  out.topPlans = Array.from(out.byPlan.entries())
    .map(([name, v]) => ({ name, ...v }))
    .sort((a, b) => b.stars - a.stars)
    .slice(0, 5);
  out.channelBreakdown = Array.from(out.byChannel.entries())
    .map(([id, stars]) => {
      const ch = channelsDb.getById(id);
      return { id, title: ch ? ch.title : (id === 'unknown' ? 'Unknown / deleted' : id), stars };
    })
    .sort((a, b) => b.stars - a.stars);
  return out;
}

// Snapshot for the admin panel header.
function dashboard(now = new Date()) {
  const today = summary(1, now);
  return {
    todayStarsNet: today.starsNet,
    todaySales: today.planSalesNet,
    todayNewUsers: today.newUsers,
    totalUsers: usersDb.count(),
    activeMembers: subscriptionsDb.countActiveUsers(now),
    expiring24h: subscriptionsDb.countActiveUsers(now, 24 * 60 * 60 * 1000),
    pendingUpi: manualDb.listPending().length,
    openTickets: ticketsDb.listOpen().length
  };
}

// ---- segments for broadcast / counts (answered by SQL, never loaded into memory) ----
const NOT_BLOCKED = "NOT COALESCE(json_extract(u.data, '$.blocked'), 0)";
const PAID = "u.id IN (SELECT user_id FROM wallet_txns WHERE type = 'recharge')";
const SUBSCRIBED = 'EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id)';
const ACTIVE = "EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.status = 'active' AND s.expires_at > ?)";
const ACTIVE_PLAN = "EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.status = 'active' AND s.expires_at > ? AND s.plan_id = ?)";

// segment: 'all' | 'paid' | 'active' | 'expired' | 'never' | 'plan:<planId>'
function segmentFilter(segment, now) {
  const at = now.toISOString();
  if (segment === 'all') return { where: '1', params: [] };
  if (segment === 'paid') return { where: PAID, params: [] };
  if (segment === 'active') return { where: ACTIVE, params: [at] };
  if (segment === 'expired') return { where: `${SUBSCRIBED} AND NOT ${ACTIVE}`, params: [at] };
  if (segment === 'never') return { where: `NOT ${PAID} AND NOT ${SUBSCRIBED}`, params: [] };
  if (segment.startsWith('plan:')) return { where: ACTIVE_PLAN, params: [at, segment.slice(5)] };
  return null;
}

function segmentCount(segment, now = new Date()) {
  const f = segmentFilter(segment, now);
  if (!f) return 0;
  return q(`SELECT COUNT(*) AS n FROM users u WHERE ${NOT_BLOCKED} AND ${f.where}`).get(...f.params).n;
}

// Next `limit` recipients after `afterRowid` ([{ rowid, id }], oldest first). Walk the
// whole segment by passing the last rowid back in; pass the same `now` every time.
function segmentBatch(segment, afterRowid, limit, now = new Date()) {
  const f = segmentFilter(segment, now);
  if (!f) return [];
  return q(`SELECT u.rowid AS rowid, u.id AS id FROM users u
            WHERE u.rowid > ? AND ${NOT_BLOCKED} AND ${f.where} ORDER BY u.rowid LIMIT ?`)
    .all(afterRowid, ...f.params, limit);
}

module.exports = { summary, dashboard, segmentCount, segmentBatch, lastDays, allocateAcrossChannels };
