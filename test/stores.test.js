const test = require('node:test');
const assert = require('node:assert');
const helpers = require('./helpers');

helpers.setup();
const jobsDb = require('../src/db/jobs');
const linksDb = require('../src/db/links');
const couponsDb = require('../src/db/coupons');
const ticketsDb = require('../src/db/tickets');
const refundsDb = require('../src/db/refunds');
const manualDb = require('../src/db/manualPayments');
const removedDb = require('../src/db/removedMembers');
const events = require('../src/db/membershipEvents');

test.beforeEach(() => helpers.resetData());

test('jobs: dedupe, claim, retry with backoff, dead, requeue, purge', () => {
  const a = jobsDb.enqueue('t', { n: 1 }, { dedupeKey: 'k', maxAttempts: 2 });
  assert.ok(a.created);
  assert.strictEqual(jobsDb.enqueue('t', { n: 2 }, { dedupeKey: 'k' }).created, false);
  const [claimed] = jobsDb.claimDue(new Date(), 5);
  assert.strictEqual(claimed.id, a.job.id);
  assert.deepStrictEqual(jobsDb.claimDue(new Date(), 5), [], 'a running job is not claimed twice');
  assert.strictEqual(jobsDb.counts().running, 1);

  const now = new Date();
  assert.strictEqual(jobsDb.fail(a.job.id, 'e1', { now, rand: () => 0 }).status, 'pending');
  assert.strictEqual(jobsDb.claimDue(now, 5).length, 0, 'retry waits for its backoff');
  assert.strictEqual(jobsDb.claimDue(new Date(now.getTime() + 60 * 1000), 5).length, 1);
  assert.strictEqual(jobsDb.fail(a.job.id, 'e2', { now }).status, 'dead');
  assert.strictEqual(jobsDb.list('dead').length, 1);
  assert.strictEqual(jobsDb.requeueDead(), 1);
  assert.strictEqual(jobsDb.counts().pending, 1);

  jobsDb.claimDue(new Date(), 5);
  jobsDb.complete(a.job.id, 'ok');
  assert.strictEqual(jobsDb.purgeDone(new Date()), 0);
  assert.strictEqual(jobsDb.purgeDone(new Date(Date.now() + 8 * 864e5)), 1);
});

test('jobs: crashed running jobs are recovered after the timeout', () => {
  const { job } = jobsDb.enqueue('t', {});
  jobsDb.claimDue(new Date(), 5);
  assert.strictEqual(jobsDb.recoverStuck(new Date(), 5 * 60 * 1000), 0);
  assert.strictEqual(jobsDb.recoverStuck(new Date(Date.now() + 6 * 60 * 1000), 5 * 60 * 1000), 1);
  assert.strictEqual(jobsDb.list('pending')[0].id, job.id);
});

test('links: lookup by invite, owner, status and expiry', () => {
  linksDb.add({ id: 'a', status: 'pending', chatId: -1, inviteLink: 'L1', ownerUserId: '5', expiresAt: new Date(Date.now() - 1000).toISOString() });
  linksDb.add({ id: 'b', status: 'pending', chatId: -1, inviteLink: 'L2', ownerUserId: '5', expiresAt: new Date(Date.now() + 99999).toISOString() });
  assert.strictEqual(linksDb.findPendingByInvite(-1, 'L1').id, 'a');
  assert.strictEqual(linksDb.findPendingByInvite(-2, 'L1'), null);
  assert.deepStrictEqual(linksDb.listPendingExpired(new Date()).map(l => l.id), ['a']);
  linksDb.update('a', { status: 'used' });
  assert.strictEqual(linksDb.findPendingByInvite(-1, 'L1'), null);
  assert.strictEqual(linksDb.findUsedByInvite(-1, 'L1').id, 'a');
  assert.strictEqual(linksDb.listByOwner(5).length, 2);
  assert.strictEqual(linksDb.update('missing', {}), null);
});

test('coupons: create, validate, consume once, deactivate', () => {
  couponsDb.create({ code: 'save10', type: 'percent', value: 10, maxUses: 1 });
  assert.throws(() => couponsDb.create({ code: 'SAVE10', type: 'percent', value: 5 }), /exists/);
  assert.ok(couponsDb.validate('SAVE10', '1', null).ok);
  assert.ok(couponsDb.consume('save10', '1'));
  assert.ok(!couponsDb.consume('save10', '1'), 'same user cannot reuse it');
  assert.strictEqual(couponsDb.validate('SAVE10', '2', null).reason, 'used_up');
  couponsDb.setActive('SAVE10', false);
  assert.strictEqual(couponsDb.validate('SAVE10', '3', null).reason, 'inactive');
  couponsDb.remove('SAVE10');
  assert.strictEqual(couponsDb.get('SAVE10'), null);
});

test('tickets: numbering, messages, close', () => {
  const t1 = ticketsDb.open('9', 'help');
  const t2 = ticketsDb.open('8', 'hi');
  assert.deepStrictEqual([t1.no, t2.no], [1, 2]);
  assert.strictEqual(ticketsDb.getOpenByUser('9').no, 1);
  ticketsDb.addMessage(1, 'admin', 'sure');
  assert.strictEqual(ticketsDb.get(1).messages.length, 2);
  assert.ok(ticketsDb.close(1, 'A'));
  assert.strictEqual(ticketsDb.close(1, 'A'), null);
  assert.strictEqual(ticketsDb.getOpenByUser('9'), null);
  assert.strictEqual(ticketsDb.listOpen().length, 1);
});

test('refunds: begin is idempotent per key; completed list respects the date filter', () => {
  assert.ok(refundsDb.begin('k', { kind: 'stars' }).created);
  assert.ok(!refundsDb.begin('k', { kind: 'stars' }).created);
  assert.strictEqual(refundsDb.listPending().length, 1);
  refundsDb.update('k', { status: 'completed', completedAt: new Date().toISOString() });
  assert.strictEqual(refundsDb.listPending().length, 0);
  assert.strictEqual(refundsDb.listCompleted(null).length, 1);
  assert.strictEqual(refundsDb.listCompleted(new Date(Date.now() + 1000).toISOString()).length, 0);
});

test('manual payments and removed members', () => {
  const p = manualDb.create('4', 100, 70);
  assert.strictEqual(manualDb.getAwaitingProof('4').id, p.id);
  manualDb.update(p.id, { status: 'pending', fileUniqueId: 'f' });
  assert.ok(manualDb.proofAlreadyUsed('f'));
  assert.strictEqual(manualDb.listPending().length, 1);
  assert.strictEqual(manualDb.getAwaitingProof('4'), null);

  removedDb.add('c1', '4', 'expired');
  removedDb.add('c2', '4', 'misuse');
  assert.ok(removedDb.isRemoved('c1', '4'));
  assert.strictEqual(removedDb.count(), 2);
  assert.strictEqual(removedDb.page(1, 1)[0].channelId, 'c2');
  assert.strictEqual(removedDb.listByUser('4').length, 2);
  assert.ok(removedDb.remove('c1', '4'));
  assert.ok(!removedDb.remove('c1', '4'));
});

test('membership events: list filters, paging and the size cap', () => {
  for (let i = 0; i < 5; i++) events.record({ chatId: '-1', userId: String(i), kind: 'joined', updateId: i });
  events.record({ chatId: '-2', userId: '0', kind: 'left', updateId: 99 });
  assert.strictEqual(events.list({ chatId: '-1' }).total, 5);
  assert.strictEqual(events.list({ userId: '0' }).total, 2);
  assert.strictEqual(events.list({ limit: 2, offset: 1 }).items.length, 2);
  assert.strictEqual(events.list().items[0].kind, 'left', 'newest first');
  assert.strictEqual(events.summarize('-1', null).joined, 5);
});
