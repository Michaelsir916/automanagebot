const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');
h.setup();

const channelsDb = require('../src/db/channels');
const plansDb = require('../src/db/plans');
const subsDb = require('../src/db/subscriptions');
const walletsDb = require('../src/db/wallets');
const couponsDb = require('../src/db/coupons');
const { clearState } = require('../src/state');
const { parseDays, quote, renewalPrice } = require('../src/services/pricing');

const USER = '77';

test.beforeEach(() => {
  h.resetData();
  clearState(USER);
  channelsDb.add({ id: 'ch_1', chatId: '-1001', title: 'Gold Channel', price: 10, perDay: true, testPrice: 1, active: true });
  plansDb.add({ id: 'plan_pd', type: 'single', title: 'Gold', channelIds: ['ch_1'], perDay: true, price: 10, testPrice: 1, active: true });
  plansDb.add({ id: 'plan_fixed', type: 'single', title: 'Old', channelIds: ['ch_1'], durationDays: 30, price: 100, testPrice: 1, active: true });
});

// A tiny stand-in for the bot: remembers handlers and lets a test press buttons / send text.
function fakeBot() {
  const actions = [];
  const texts = [];
  return {
    action: (re, fn) => actions.push([re, fn]),
    on: (event, fn) => { if (event === 'text') texts.push(fn); },
    async press(data, ctx) {
      for (const [re, fn] of actions) {
        const m = typeof re === 'string' ? (re === data ? [data] : null) : data.match(re);
        if (m) { ctx.match = m; return fn(ctx); }
      }
      throw new Error(`no handler for ${data}`);
    },
    async type(text, ctx) {
      ctx.message = { text };
      let i = 0;
      const next = () => (i < texts.length ? texts[i++](ctx, next) : undefined);
      return next();
    }
  };
}

function fakeCtx() {
  const replies = [];
  return {
    replies,
    from: { id: Number(USER) },
    telegram: h.fakeTelegram(),
    reply: async (text, extra) => { replies.push({ text, extra }); },
    editMessageText: async () => {},
    last: () => replies[replies.length - 1],
    buttons: () => {
      const kb = replies[replies.length - 1].extra && replies[replies.length - 1].extra.reply_markup;
      return kb ? kb.inline_keyboard.flat().map(b => b.callback_data) : [];
    }
  };
}

function setupBot() {
  const bot = fakeBot();
  require('../src/handlers/subscribe').register(bot);
  require('../src/handlers/channels').register(bot);
  return bot;
}

test('parseDays accepts whole days from 1 to 365 only', () => {
  for (const ok of ['1', '7', ' 30 ', '365']) assert.ok(parseDays(ok), ok);
  for (const bad of ['0', '366', '2.5', '-3', 'abc', '', '7 days', '1e2', '٣']) assert.strictEqual(parseDays(bad), null, bad);
});

test('per-day quote = price x days; coupon and admin test price work on top', () => {
  assert.strictEqual(quote(plansDb.getById('plan_pd'), USER, null, 7).final, 70);
  assert.strictEqual(quote(plansDb.getById('plan_pd'), USER, null, 7).days, 7);
  assert.strictEqual(quote(plansDb.getById('plan_fixed'), USER, null, 7).final, 100, 'fixed plans ignore the chosen days');
  assert.strictEqual(quote(plansDb.getById('plan_fixed'), USER, null, 7).days, 30);
  couponsDb.create({ code: 'TEN', type: 'percent', value: 10, maxUses: 0 });
  assert.strictEqual(quote(plansDb.getById('plan_pd'), USER, 'TEN', 10).final, 90);
  assert.strictEqual(quote(plansDb.getById('plan_pd'), '1', null, 30).final, 1, 'admin test price is flat');
  assert.strictEqual(renewalPrice(plansDb.getById('plan_pd'), USER, 3), 30);
});

test('plan flow: card -> choose days -> type a number -> confirm shows the total -> buy', async () => {
  walletsDb.addTransaction(USER, 500, 'recharge', {});
  const bot = setupBot();
  const ctx = fakeCtx();

  await bot.press('plan_view_plan_pd', ctx);
  assert.match(ctx.last().text, /per day/);
  assert.ok(ctx.buttons().includes('plan_days_plan_pd'));
  assert.ok(!ctx.buttons().some(b => b.startsWith('plan_confirm_')), 'no fixed Unlock button');

  await bot.press('plan_days_plan_pd', ctx);
  assert.match(ctx.last().text, /How many days/);

  for (const bad of ['0', '2.5', '400', 'abc']) {
    await bot.type(bad, ctx);
    assert.match(ctx.last().text, /whole number from 1 to 365/, bad);
  }

  await bot.type('7', ctx);
  assert.match(ctx.last().text, /70/);
  assert.match(ctx.last().text, /7 day/);
  assert.ok(ctx.buttons().includes('plan_buy_plan_pd_d7'));

  await bot.press('plan_buy_plan_pd_d7', ctx);
  assert.strictEqual(walletsDb.getBalance(USER), 430);
  const [sub] = subsDb.listByUser(USER);
  assert.strictEqual(sub.periodDays, 7);
  assert.strictEqual(sub.planId, 'plan_pd');
  const days = (new Date(sub.expiresAt) - Date.now()) / 864e5;
  assert.ok(days > 6.99 && days <= 7, `expires in ${days} days`);
  const txn = walletsDb.getWallet(USER).transactions.find(t => t.type === 'plan_purchase');
  assert.strictEqual(txn.days, 7);
  assert.strictEqual(txn.amount, -70);
});

test('per-day plan with too little balance shows the recharge screen, not a purchase', async () => {
  walletsDb.addTransaction(USER, 20, 'recharge', {});
  const bot = setupBot();
  const ctx = fakeCtx();
  await bot.press('plan_days_plan_pd', ctx);
  await bot.type('5', ctx);
  assert.match(ctx.last().text, /Insufficient/);
  assert.ok(ctx.buttons().includes('wallet_recharge'));
  assert.strictEqual(walletsDb.getBalance(USER), 20);
  assert.strictEqual(subsDb.listByUser(USER).length, 0);
});

test('a forged or missing day count never charges anything', async () => {
  walletsDb.addTransaction(USER, 500, 'recharge', {});
  const bot = setupBot();
  const ctx = fakeCtx();
  await bot.press('plan_buy_plan_pd_d999', ctx);   // out of range
  await bot.press('plan_buy_plan_pd', ctx);        // no days at all
  assert.strictEqual(walletsDb.getBalance(USER), 500);
  assert.strictEqual(subsDb.listByUser(USER).length, 0);
  assert.match(ctx.last().text, /How many days/);
});

test('fixed-length plans keep working exactly as before', async () => {
  walletsDb.addTransaction(USER, 500, 'recharge', {});
  const bot = setupBot();
  const ctx = fakeCtx();
  await bot.press('plan_view_plan_fixed', ctx);
  assert.ok(ctx.buttons().includes('plan_confirm_plan_fixed'));
  await bot.press('plan_confirm_plan_fixed', ctx);
  assert.ok(ctx.buttons().includes('plan_buy_plan_fixed'));
  await bot.press('plan_buy_plan_fixed', ctx);
  assert.strictEqual(walletsDb.getBalance(USER), 400);
  assert.strictEqual(subsDb.listByUser(USER)[0].periodDays, 30);
});

test('quick channel unlock: choose days, confirm, pay price x days', async () => {
  walletsDb.addTransaction(USER, 100, 'recharge', {});
  const bot = setupBot();
  const ctx = fakeCtx();

  await bot.press('view_channel_ch_1', ctx);
  assert.match(ctx.last().text, /per day/);
  assert.ok(ctx.buttons().includes('chdays_ch_1'));

  await bot.press('chdays_ch_1', ctx);
  await bot.type('0', ctx);
  assert.match(ctx.last().text, /whole number/);
  await bot.type('5', ctx);
  assert.match(ctx.last().text, /50/);
  assert.ok(ctx.buttons().includes('unlock_ch_1_d5'));

  await bot.press('unlock_ch_1_d5', ctx);
  assert.strictEqual(walletsDb.getBalance(USER), 50);
  const [sub] = subsDb.listByUser(USER);
  assert.strictEqual(sub.periodDays, 5);
  assert.strictEqual(sub.channelId, 'ch_1');
});

test('auto-renew charges the days the member bought and extends by the same days', async () => {
  require('../src/db/settings').set('renewDiscountPct', 0); // keep the numbers simple
  walletsDb.addTransaction(USER, 100, 'recharge', {});
  const [s] = subsDb.startGroup([{ channelId: 'ch_1', chatId: '-1001', linkId: 'l1' }], USER, 5, 'plan_pd');
  subsDb.setGroupAutoRenew(s.groupId, true);
  const before = subsDb.get('ch_1', USER).expiresAt;
  const { processDueRenewals } = require('../src/jobs/autoRenew');
  const tg = h.fakeTelegram();

  await processDueRenewals(tg, new Date(Date.now() + 2 * 864e5));
  assert.strictEqual(walletsDb.getBalance(USER), 100, 'not due yet: nothing charged');

  await processDueRenewals(tg, new Date(Date.now() + 5 * 864e5 - 1000));
  assert.strictEqual(walletsDb.getBalance(USER), 50, '5 days x 10 stars');
  const after = subsDb.get('ch_1', USER);
  assert.ok(new Date(after.expiresAt) > new Date(before));
  assert.strictEqual(after.periodDays, 5);
  assert.strictEqual(walletsDb.getWallet(USER).transactions.find(t => t.type === 'plan_auto_renew').days, 5);
});

test('admin wizards create per-day channels and plans without asking for a length', async () => {
  const { setState, getState } = require('../src/state');
  const bot = fakeBot();
  require('../src/handlers/admin/channelManage').register(bot);
  require('../src/handlers/admin/planManage').register(bot);
  const ctx = fakeCtx();
  ctx.from = { id: 1 };
  clearState(1);

  setState(1, 'admin_add_channel_testprice', { chatId: '-100999', title: 'New Ch', price: 7 });
  await bot.type('1', ctx);
  const channel = channelsDb.listActive().find(c => c.title === 'New Ch');
  assert.strictEqual(channel.perDay, true);
  assert.strictEqual(channel.price, 7);
  assert.ok(!channel.durationDays);
  assert.match(ctx.last().text, /per day/);

  setState(1, 'admin_plan_single_title', { channelId: channel.id });
  await bot.type('Silver', ctx);
  assert.match(ctx.last().text, /PER DAY/);
  await bot.type('3', ctx);
  await bot.type('1', ctx);
  const plan = plansDb.list().find(p => p.title === 'Silver');
  assert.strictEqual(plan.perDay, true);
  assert.strictEqual(plan.price, 3);
  assert.ok(!plan.durationDays);
  assert.strictEqual(getState(1), null);
});

test('switching an old fixed plan to per-day pricing', async () => {
  const bot = fakeBot();
  require('../src/handlers/admin/planManage').register(bot);
  const ctx = fakeCtx();
  ctx.from = { id: 1 };
  await bot.press('admin_plan_perday_plan_fixed', Object.assign(ctx, { answerCbQuery: async () => {} }));
  await bot.type('4', ctx);
  const plan = plansDb.getById('plan_fixed');
  assert.deepStrictEqual([plan.perDay, plan.price, plan.durationDays], [true, 4, null]);
});
