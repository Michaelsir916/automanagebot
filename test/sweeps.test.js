const test = require('node:test');
const assert = require('node:assert');
const helpers = require('./helpers');

helpers.setup();
const subsDb = require('../src/db/subscriptions');
const settingsDb = require('../src/db/settings');
const { sweepReminders, sweepWinback } = require('../src/jobs/reminders');

test.beforeEach(() => helpers.resetData());

function fakeTelegram() {
  const sent = [];
  return { sent, sendMessage: async (id) => { sent.push(String(id)); return {}; } };
}

const give = (userId, channelId, days) =>
  subsDb.startGroup([{ channelId, chatId: 1, linkId: 'l' }], String(userId), days, null)[0];

test('reminders: only subscriptions inside the window get one message, once', async () => {
  give(1, 'c1', 2);     // inside the 3-day window -> reminded
  give(2, 'c2', 10);    // far from expiry -> not reminded
  const gone = give(3, 'c3', 2);
  subsDb.markExpired('c3', '3'); // no longer active -> not reminded
  assert.ok(gone);

  const tg = fakeTelegram();
  await sweepReminders(tg);
  assert.deepStrictEqual(tg.sent, ['1']);
  await sweepReminders(tg);
  assert.deepStrictEqual(tg.sent, ['1'], 'the same period is never reminded twice');
});

test('win-back: only recently expired users without a live subscription', async () => {
  settingsDb.set('winbackEnabled', true);
  settingsDb.set('winbackDiscountPct', 20);
  const expire = (userId, channelId, daysAgo) => {
    give(userId, channelId, -daysAgo);
    subsDb.markExpired(channelId, String(userId));
  };
  expire(7, 'c7', 4);    // expired 4 days ago -> gets the first message
  expire(8, 'c8', 40);   // far too old -> nothing
  expire(9, 'c9', 4);    // expired recently BUT has a live subscription -> nothing
  give(9, 'c10', 30);
  expire(11, 'c11', 1);  // expired yesterday -> too early

  const tg = fakeTelegram();
  await sweepWinback(tg);
  assert.deepStrictEqual(tg.sent, ['7']);
  await sweepWinback(tg);
  assert.deepStrictEqual(tg.sent, ['7'], 'the first message is sent only once');
});

test('subscription range queries: ending-before and expired-between', () => {
  give(1, 'c1', 2);
  give(2, 'c2', 20);
  const now = new Date();
  const inDays = d => new Date(now.getTime() + d * 864e5);
  assert.strictEqual(subsDb.listActiveGroupsEndingBefore(inDays(3), now).length, 1);
  assert.strictEqual(subsDb.listActiveGroupsEndingBefore(inDays(30), now).length, 2);
  give(3, 'c3', -5);
  subsDb.markExpired('c3', '3');
  assert.strictEqual(subsDb.listExpiredGroupsBetween(inDays(-6), inDays(-4)).length, 1);
  assert.strictEqual(subsDb.listExpiredGroupsBetween(inDays(-3), inDays(0)).length, 0);
  assert.ok(subsDb.hasActive('1', now));
  assert.ok(!subsDb.hasActive('3', now));
});
