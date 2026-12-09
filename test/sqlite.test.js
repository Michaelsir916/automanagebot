const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const helpers = require('./helpers');

helpers.setup();
const sqlite = require('../src/db/sqlite');
const walletsDb = require('../src/db/wallets');
const usersDb = require('../src/db/users');
const paymentsDb = require('../src/db/payments');
const subsDb = require('../src/db/subscriptions');
const legacy = require('../src/db/legacy');
const backup = require('../src/services/backup');

test.beforeEach(() => helpers.resetData());

test('old JSON files are migrated once and renamed', () => {
  const dir = process.env.BOT_DATA_DIR;
  const sub = { id: 's1', groupId: 'g1', planId: 'p1', channelId: 'c1', userId: '7', autoRenew: false, flags: {}, status: 'active', expiresAt: '2099-01-01T00:00:00.000Z' };
  fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify({ users: { 7: { id: '7', username: 'Bob', referralCode: 'R7' } } }));
  fs.writeFileSync(path.join(dir, 'wallets.json'), JSON.stringify({ wallets: { 7: { balance: 30, transactions: [{ id: 't1', type: 'recharge', amount: 30, telegramPaymentChargeId: 'ch1' }] } } }));
  fs.writeFileSync(path.join(dir, 'payments.json'), JSON.stringify({ payments: [{ id: 'p', userId: '7', stars: 30, telegramPaymentChargeId: 'ch1' }] }));
  fs.writeFileSync(path.join(dir, 'subscriptions.json'), JSON.stringify({ subscriptions: { 'c1:7': sub } }));

  assert.strictEqual(walletsDb.getBalance('7'), 30);
  assert.strictEqual(walletsDb.getWallet('7').transactions.length, 1);
  assert.ok(walletsDb.hasChargeId('7', 'ch1'));
  assert.strictEqual(usersDb.findByUsername('@bob').id, '7');
  assert.strictEqual(paymentsDb.statusOf(paymentsDb.getByCharge('ch1')), 'credited');
  assert.strictEqual(subsDb.get('c1', '7').groupId, 'g1');
  assert.ok(fs.existsSync(path.join(dir, 'wallets.json.migrated')));
  assert.ok(!fs.existsSync(path.join(dir, 'wallets.json')));
});

test('tryDebit never overspends and rolls back as one step', () => {
  walletsDb.addTransaction('1', 10, 'recharge', {});
  assert.strictEqual(walletsDb.tryDebit('1', 25, 'plan_purchase', {}), null);
  assert.strictEqual(walletsDb.getBalance('1'), 10);
  const w = walletsDb.tryDebit('1', 4, 'plan_purchase', {});
  assert.strictEqual(w.balance, 6);
  assert.strictEqual(w.transactions[w.transactions.length - 1].amount, -4);
  assert.strictEqual(walletsDb.getWallet('1').transactions.length, 2);
});

test('a failing step inside a transaction leaves nothing behind', () => {
  assert.throws(() => sqlite.tx(() => {
    walletsDb.addTransaction('1', 50, 'recharge', {});
    throw new Error('boom');
  }), /boom/);
  assert.strictEqual(walletsDb.getBalance('1'), 0);
});

test('payment begin() is idempotent per charge id', () => {
  const a = paymentsDb.begin({ chargeId: 'x', userId: '1', stars: 5 });
  const b = paymentsDb.begin({ chargeId: 'x', userId: '1', stars: 5 });
  assert.strictEqual(a.created, true);
  assert.strictEqual(b.created, false);
  assert.strictEqual(paymentsDb.listAll().length, 1);
});

test('backup export and restore round-trip through SQLite', () => {
  usersDb.touch({ id: 9, username: 'Amy', first_name: 'Amy' });
  walletsDb.addTransaction('9', 20, 'recharge', { telegramPaymentChargeId: 'c9' });
  paymentsDb.begin({ chargeId: 'c9', userId: '9', stars: 20 });
  subsDb.startGroup([{ channelId: 'c1', chatId: -1, linkId: 'l1' }, { channelId: 'c2', chatId: -2, linkId: 'l2' }], '9', 30, 'plan1');
  const before = legacy.exportFiles();
  const parsed = backup.parseBackup(backup.makeBuffer());

  helpers.resetData();
  backup.applyBackup(parsed);
  assert.deepStrictEqual(legacy.exportFiles(), before);
  assert.strictEqual(subsDb.listGroupsByUser('9').length, 1);
  assert.strictEqual(subsDb.listGroupsByUser('9')[0].channelIds.length, 2);
});

test('user lastSeen is not rewritten on every update', () => {
  usersDb.touch({ id: 3, username: 'a', first_name: 'A' });
  const first = usersDb.get(3).lastSeen;
  usersDb.touch({ id: 3, username: 'a', first_name: 'A' });
  assert.strictEqual(usersDb.get(3).lastSeen, first);
});

test('subscription queries: expiry sweep, renewal window, plan history', () => {
  const [s] = subsDb.startGroup([{ channelId: 'c1', chatId: 1, linkId: 'l' }], '4', 10, 'planA');
  assert.strictEqual(subsDb.listActiveExpired(new Date()).length, 0);
  assert.strictEqual(subsDb.listActiveExpired(new Date(Date.now() + 11 * 864e5)).length, 1);
  subsDb.setGroupAutoRenew(s.groupId, true);
  assert.strictEqual(subsDb.listGroupsDueForRenewal(2 * 864e5).length, 0);
  assert.strictEqual(subsDb.listGroupsDueForRenewal(11 * 864e5).length, 1);
  assert.ok(subsDb.hasHadPlan('4', 'planA'));
  assert.ok(!subsDb.hasHadPlan('4', 'planB'));
  assert.strictEqual(subsDb.findActiveGroupByPlan('4', 'planA').groupId, s.groupId);
});

test('every legacy JSON file is migrated, and an export/import round trip is lossless', () => {
  const dir = process.env.BOT_DATA_DIR;
  const now = new Date().toISOString();
  const files = {
    'links.json': { links: { l1: { id: 'l1', status: 'pending', chatId: -100, inviteLink: 'https://t.me/+x', ownerUserId: '7', expiresAt: '2099-01-01T00:00:00.000Z' } } },
    'removedMembers.json': { removed: { 'c1:7': { channelId: 'c1', userId: '7', reason: 'expired', removedAt: now } } },
    'refunds.json': { refunds: [{ id: 'rf1', key: 'k1', status: 'completed', kind: 'stars', completedAt: now }] },
    'manualPayments.json': { items: { u1: { id: 'u1', userId: '7', status: 'pending', fileUniqueId: 'f1', rupees: 100, stars: 70 } } },
    'tickets.json': { seq: 2, tickets: { 1: { no: 1, userId: '7', status: 'closed', messages: [] }, 2: { no: 2, userId: '7', status: 'open', messages: [] } } },
    'jobs.json': { jobs: [{ id: 'j1', type: 'x', status: 'pending', runAt: now, updatedAt: now, dedupeKey: 'd1', attempts: 0, maxAttempts: 3 }] },
    'membership_events.json': { trackingSince: now, events: [{ id: 'm1', at: now, chatId: '-100', userId: '7', kind: 'joined', updateId: 5 }] },
    'coupons.json': { coupons: { SAVE10: { code: 'SAVE10', type: 'percent', value: 10, maxUses: 0, used: 0, usedBy: [], planIds: [], active: true } } }
  };
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(content));

  assert.strictEqual(require('../src/db/links').findPendingByInvite(-100, 'https://t.me/+x').id, 'l1');
  for (const name of Object.keys(files)) assert.ok(fs.existsSync(path.join(dir, `${name}.migrated`)), name);
  assert.ok(require('../src/db/removedMembers').isRemoved('c1', '7'));
  assert.strictEqual(require('../src/db/refunds').getByKey('k1').id, 'rf1');
  assert.ok(require('../src/db/manualPayments').proofAlreadyUsed('f1'));
  assert.strictEqual(require('../src/db/tickets').getOpenByUser('7').no, 2);
  assert.strictEqual(require('../src/db/tickets').open('7', 'again').no, 3);
  assert.strictEqual(require('../src/db/jobs').counts().pending, 1);
  assert.strictEqual(require('../src/db/membershipEvents').trackingSince(), now);
  assert.strictEqual(require('../src/db/coupons').get('save10').value, 10);

  const exported = legacy.exportFiles();
  helpers.resetData();
  legacy.importFiles(exported);
  assert.deepStrictEqual(legacy.exportFiles(), exported);
});
