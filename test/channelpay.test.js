const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');
h.setup();

const payDb = require('../src/db/channelPay');
const walletsDb = require('../src/db/wallets');
const svc = require('../src/services/channelPayments');

const USER = '5001';
const CHAT = '-1001111111111';
const DAY = 24 * 60 * 60 * 1000;

test.beforeEach(() => h.resetData());

function addChannel(over = {}) {
  return payDb.addChannel({
    id: 'pch_a', chatId: CHAT, title: 'Pay A', active: true, createdAt: new Date().toISOString(), createdBy: '1', ...over
  });
}

// A fake Telegram whose subscription links are numbered.
function tgWith(overrides = {}) {
  let n = 0;
  return h.fakeTelegram({
    callApi: async (method, params) => {
      if (method === 'createChatSubscriptionInviteLink') return { invite_link: `https://t.me/+sub${++n}`, ...params };
      return true;
    },
    ...overrides
  });
}

const joinUpdate = (link, { userId = USER, price, oldStatus = 'left', newStatus = 'member', chatId = CHAT } = {}) => ({
  chat: { id: Number(chatId) },
  old_chat_member: { status: oldStatus, user: { id: Number(userId) } },
  new_chat_member: { status: newStatus, user: { id: Number(userId), first_name: 'Test' } },
  invite_link: link ? { invite_link: link, ...(price !== undefined ? { subscription_price: price } : {}) } : undefined
});

test('creates a 30-day subscription link for exactly the chosen amount', async () => {
  addChannel();
  const tg = tgWith();
  const res = await svc.createRechargeLink(tg, USER, 150);
  assert.strictEqual(res.status, 'ok');
  const call = tg.calls.find(c => c.name === 'callApi');
  assert.strictEqual(call.args[0], 'createChatSubscriptionInviteLink');
  assert.strictEqual(call.args[1].subscription_price, 150);
  assert.strictEqual(call.args[1].subscription_period, 2592000);
  assert.strictEqual(call.args[1].chat_id, CHAT);
  assert.ok(call.args[1].name.length <= 32);
});

test('hands out the same unused link again instead of making a new one', async () => {
  addChannel();
  const tg = tgWith();
  const a = await svc.createRechargeLink(tg, USER, 100);
  const b = await svc.createRechargeLink(tg, USER, 100);
  assert.strictEqual(b.link.id, a.link.id);
  assert.strictEqual(tg.calls.filter(c => c.name === 'callApi').length, 1);
  const c = await svc.createRechargeLink(tg, USER, 200); // another amount needs its own link
  assert.notStrictEqual(c.link.id, a.link.id);
});

test('rejects bad amounts and reports when no payment channel can be used', async () => {
  const tg = tgWith();
  assert.strictEqual((await svc.createRechargeLink(tg, USER, 0)).status, 'invalid');
  assert.strictEqual((await svc.createRechargeLink(tg, USER, 10001)).status, 'invalid');
  assert.strictEqual((await svc.createRechargeLink(tg, USER, 50)).status, 'none');
  addChannel({ active: false });
  assert.strictEqual((await svc.createRechargeLink(tg, USER, 50)).status, 'none');
});

test('a join through the paid link credits the wallet once, even if the update repeats', async () => {
  addChannel();
  const tg = tgWith();
  const { link } = await svc.createRechargeLink(tg, USER, 100);

  const first = await svc.onMemberUpdate(tg, joinUpdate(link.inviteLink, { price: 100 }));
  assert.strictEqual(first.status, 'credited');
  const afterFirst = walletsDb.getBalance(USER);
  assert.ok(afterFirst >= 100);

  // the same update delivered again, and a rejoin while the subscription still runs
  await svc.onMemberUpdate(tg, joinUpdate(link.inviteLink, { price: 100 }));
  assert.strictEqual(walletsDb.getBalance(USER), afterFirst);
  assert.strictEqual(payDb.listActiveSubsOfUser(USER).length, 1);
  assert.strictEqual(payDb.getLink(link.id).status, 'used');
});

test('a join without one of our links, or with another price, credits nothing', async () => {
  addChannel();
  const tg = tgWith();
  assert.strictEqual((await svc.onMemberUpdate(tg, joinUpdate(null))).status, 'no_payment_link');
  assert.strictEqual((await svc.onMemberUpdate(tg, joinUpdate('https://t.me/+unknown'))).status, 'no_payment_link');

  const { link } = await svc.createRechargeLink(tg, USER, 100);
  const res = await svc.onMemberUpdate(tg, joinUpdate(link.inviteLink, { price: 5 }));
  assert.strictEqual(res.status, 'price_mismatch');
  assert.strictEqual(walletsDb.getBalance(USER), 0);
  assert.ok(tg.calls.some(c => c.name === 'sendMessage' && /price mismatch/i.test(c.args[1])));
});

test('leaving or other chats are ignored', async () => {
  addChannel();
  const tg = tgWith();
  const { link } = await svc.createRechargeLink(tg, USER, 100);
  assert.strictEqual((await svc.onMemberUpdate(tg, joinUpdate(link.inviteLink, { oldStatus: 'member', newStatus: 'left' }))).status, 'ignored');
  assert.strictEqual((await svc.onMemberUpdate(tg, joinUpdate(link.inviteLink, { chatId: '-100999' }))).status, 'not_pay_channel');
  assert.strictEqual(walletsDb.getBalance(USER), 0);
});

test('one subscription per channel: the next channel is used, then "busy"', async () => {
  addChannel();
  addChannel({ id: 'pch_b', chatId: '-1002222222222', title: 'Pay B' });
  const tg = tgWith();
  const a = await svc.createRechargeLink(tg, USER, 100);
  assert.strictEqual(a.channel.id, 'pch_a');
  await svc.onMemberUpdate(tg, joinUpdate(a.link.inviteLink, { price: 100 }));

  const b = await svc.createRechargeLink(tg, USER, 100);
  assert.strictEqual(b.channel.id, 'pch_b');
  await svc.onMemberUpdate(tg, joinUpdate(b.link.inviteLink, { price: 100, chatId: '-1002222222222' }));

  assert.strictEqual((await svc.createRechargeLink(tg, USER, 100)).status, 'busy');
});

test('renewal: still in the channel after the month -> next month credited; gone -> ended', async () => {
  addChannel();
  const tg = tgWith();
  const t0 = Date.now();
  const { link } = await svc.createRechargeLink(tg, USER, 100, t0);
  await svc.onMemberUpdate(tg, joinUpdate(link.inviteLink, { price: 100 }), t0);
  const afterJoin = walletsDb.getBalance(USER);

  // too early: nothing happens
  let r = await svc.processRenewals(tg, t0 + 29 * DAY);
  assert.deepStrictEqual(r, { credited: 0, ended: 0 });

  // after the month (plus grace) and the user is still a member
  r = await svc.processRenewals(tg, t0 + 31 * DAY);
  assert.strictEqual(r.credited, 1);
  assert.ok(walletsDb.getBalance(USER) >= afterJoin + 100);
  const sub = payDb.listActiveSubsOfUser(USER)[0];
  assert.strictEqual(sub.cycles, 2);

  // running it again the same day must not credit again
  const balance = walletsDb.getBalance(USER);
  r = await svc.processRenewals(tg, t0 + 31 * DAY);
  assert.strictEqual(r.credited, 0);
  assert.strictEqual(walletsDb.getBalance(USER), balance);

  // next month: Telegram removed the user (subscription cancelled)
  const gone = h.fakeTelegram({ getChatMember: async () => ({ status: 'left' }) });
  r = await svc.processRenewals(gone, t0 + 62 * DAY);
  assert.deepStrictEqual(r, { credited: 0, ended: 1 });
  assert.strictEqual(payDb.listActiveSubsOfUser(USER).length, 0);
  assert.strictEqual(walletsDb.getBalance(USER), balance);
});

test('renewal: a Telegram outage never ends or credits a subscription', async () => {
  addChannel();
  const tg = tgWith();
  const t0 = Date.now();
  const { link } = await svc.createRechargeLink(tg, USER, 100, t0);
  await svc.onMemberUpdate(tg, joinUpdate(link.inviteLink, { price: 100 }), t0);
  const balance = walletsDb.getBalance(USER);

  const down = h.fakeTelegram({ getChatMember: async () => { throw h.timeoutError(); } });
  const r = await svc.processRenewals(down, t0 + 31 * DAY);
  assert.deepStrictEqual(r, { credited: 0, ended: 0 });
  assert.strictEqual(payDb.listActiveSubsOfUser(USER).length, 1);
  assert.strictEqual(walletsDb.getBalance(USER), balance);
});

test('a credit recorded but not finished is completed once by the reconciler', async () => {
  addChannel();
  const tg = tgWith();
  const sub = {
    id: 'cs_x', userId: USER, channelId: 'pch_a', chatId: CHAT, linkId: 'pl_x', stars: 40,
    status: 'active', cycles: 1, startedAt: new Date().toISOString(), nextCheckAt: new Date(Date.now() + 30 * DAY).toISOString()
  };
  // crash right after the ledger row was written
  payDb.createSubWithCredit(sub, { key: 'cs_x:1', userId: USER, subId: 'cs_x', channelId: 'pch_a', stars: 40, cycle: 1 });
  assert.strictEqual(walletsDb.getBalance(USER), 0);

  assert.strictEqual(await svc.reconcileCredits(tg, { minAgeMs: 0 }), 1);
  const balance = walletsDb.getBalance(USER);
  assert.ok(balance >= 40);
  assert.strictEqual(payDb.getCredit('cs_x:1').status, 'credited');

  assert.strictEqual(await svc.reconcileCredits(tg, { minAgeMs: 0 }), 0);
  assert.strictEqual(walletsDb.getBalance(USER), balance);
});

test('unused links are revoked after a day, used ones never', async () => {
  addChannel();
  const tg = tgWith();
  const t0 = Date.now();
  const unused = (await svc.createRechargeLink(tg, '6001', 10, t0)).link;
  const used = (await svc.createRechargeLink(tg, '6002', 10, t0)).link;
  await svc.onMemberUpdate(tg, joinUpdate(used.inviteLink, { userId: '6002', price: 10 }), t0);

  assert.strictEqual(await svc.sweepStaleLinks(tg, t0 + 2 * 60 * 60 * 1000), 0);
  assert.strictEqual(await svc.sweepStaleLinks(tg, t0 + 25 * 60 * 60 * 1000), 1);
  assert.strictEqual(payDb.getLink(unused.id).status, 'revoked');
  assert.strictEqual(payDb.getLink(used.id).status, 'used');
  assert.ok(tg.calls.some(c => c.name === 'revokeChatInviteLink' && c.args[1] === unused.inviteLink));
});

test('payment channel data survives backup export and import', () => {
  addChannel();
  payDb.addLink({ id: 'pl_1', channelId: 'pch_a', chatId: CHAT, userId: USER, inviteLink: 'https://t.me/+x', stars: 5, status: 'pending', createdAt: new Date().toISOString() });
  const dump = JSON.parse(JSON.stringify(payDb.exportLegacy()));
  h.resetData();
  payDb.importLegacy(dump);
  assert.strictEqual(payDb.listChannels().length, 1);
  assert.strictEqual(payDb.getLink('pl_1').stars, 5);
});
