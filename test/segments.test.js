const test = require('node:test');
const assert = require('node:assert');
const helpers = require('./helpers');

helpers.setup();
const stats = require('../src/services/stats');
const usersDb = require('../src/db/users');
const walletsDb = require('../src/db/wallets');
const subsDb = require('../src/db/subscriptions');

test.beforeEach(() => helpers.resetData());

const addUser = id => usersDb.touch({ id, username: `u${id}`, first_name: `U${id}` });
const sub = (userId, days, planId) =>
  subsDb.startGroup([{ channelId: `c${userId}`, chatId: 1, linkId: 'l' }], String(userId), days, planId);

function seed() {
  [1, 2, 3, 4, 5, 6].forEach(addUser);
  walletsDb.addTransaction('1', 50, 'recharge', {});          // 1: paid, never subscribed
  sub(2, 30, 'planA');                                         // 2: active on planA
  sub(3, -5, 'planA');                                         // 3: expired
  usersDb.markBlocked('4');                                    // 4: blocked, must never be targeted
  walletsDb.addTransaction('4', 10, 'recharge', {});
  sub(5, 30, 'planB');                                         // 5: active on planB
}

const ids = (segment, now) => {
  const out = [];
  for (let after = 0, b = stats.segmentBatch(segment, after, 2, now); b.length; b = stats.segmentBatch(segment, after, 2, now)) {
    b.forEach(r => out.push(r.id));
    after = b[b.length - 1].rowid;
  }
  return out;
};

test('segments select the right users and skip blocked ones', () => {
  seed();
  const now = new Date();
  assert.deepStrictEqual(ids('all', now), ['1', '2', '3', '5', '6']);
  assert.deepStrictEqual(ids('paid', now), ['1']);
  assert.deepStrictEqual(ids('active', now), ['2', '5']);
  assert.deepStrictEqual(ids('expired', now), ['3']);
  assert.deepStrictEqual(ids('never', now), ['6']);
  assert.deepStrictEqual(ids('plan:planA', now), ['2']);
  assert.deepStrictEqual(ids('nonsense', now), []);
});

test('segmentCount matches the batches it walks, whatever the batch size', () => {
  seed();
  for (const seg of ['all', 'paid', 'active', 'expired', 'never', 'plan:planB']) {
    assert.strictEqual(stats.segmentCount(seg), ids(seg, new Date()).length, seg);
  }
});

test('batches walk the segment exactly once even when users get blocked mid-way', () => {
  [1, 2, 3, 4, 5].forEach(addUser);
  const seen = [];
  const now = new Date();
  for (let after = 0, b = stats.segmentBatch('all', after, 2, now); b.length; b = stats.segmentBatch('all', after, 2, now)) {
    b.forEach(r => { seen.push(r.id); usersDb.markBlocked(r.id); });
    after = b[b.length - 1].rowid;
  }
  assert.deepStrictEqual(seen, ['1', '2', '3', '4', '5']);
});

test('dashboard counts come from SQL and agree with the data', () => {
  seed();
  const d = stats.dashboard();
  assert.strictEqual(d.totalUsers, 6);
  assert.strictEqual(d.activeMembers, 2);
  assert.strictEqual(d.todayNewUsers, 6);
  assert.strictEqual(subsDb.countActiveUsers(new Date(), 24 * 60 * 60 * 1000), 0);
  sub(6, 0.5, 'planC');
  assert.strictEqual(subsDb.countActiveUsers(new Date(), 24 * 60 * 60 * 1000), 1);
});

test('summary only reads recent rows but still counts them', () => {
  const old = new Date(Date.now() - 40 * 864e5).toISOString();
  walletsDb.addTransaction('1', -20, 'plan_purchase', { planTitle: 'Old', date: old });
  walletsDb.addTransaction('1', -30, 'plan_purchase', { planTitle: 'New' });
  assert.strictEqual(stats.summary(7).planSales, 30);
  assert.strictEqual(stats.summary(0).planSales, 50);
});

test('referral leaderboard ranks rewarded referrals only', () => {
  [10, 11, 12, 13].forEach(addUser);
  usersDb.update('11', { referredBy: '10', referralRewarded: true });
  usersDb.update('12', { referredBy: '10', referralRewarded: true });
  usersDb.update('13', { referredBy: '11', referralRewarded: false });
  assert.deepStrictEqual(usersDb.topReferrers(5), [['10', 2]]);
});

test('active-subscription lookups use the per-user index (guards against a quadratic plan)', () => {
  const { q } = require('../src/db/sqlite');
  const plan = q("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM users u WHERE EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.status = 'active' AND s.expires_at > ?)")
    .all(new Date().toISOString()).map(r => r.detail).join(' | ');
  assert.match(plan, /sub_user_status/);
});
