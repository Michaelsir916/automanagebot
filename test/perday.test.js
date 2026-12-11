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

function fakeCtx(userId = USER) {
  const replies = [];
  return {
    replies,
    from: { id: Number(userId) },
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

test('the quick "7 days" button goes straight to the confirm screen', async () => {
  // A different member: a repeat purchase of the same plan within 25 s is blocked on purpose.
  walletsDb.addTransaction('78', 500, 'recharge', {});
  const bot = setupBot();
  const ctx = fakeCtx('78');
  await bot.press('plan_days_plan_pd', ctx);
  assert.ok(ctx.buttons().includes('plan_pick_plan_pd_7'));
  await bot.press('plan_pick_plan_pd_7', ctx);
  assert.match(ctx.last().text, /70/);
  assert.ok(ctx.buttons().includes('plan_buy_plan_pd_d7'));
  await bot.press('plan_buy_plan_pd_d7', ctx);
  assert.strictEqual(walletsDb.getBalance('78'), 430);
});

test('one list shows channels and bundles together; the old Channels buttons land there', async () => {
  channelsDb.add({ id: 'ch_2', chatId: '-1002', title: 'Silver Channel', active: true });
  channelsDb.add({ id: 'ch_off', chatId: '-1003', title: 'Hidden', active: false });
  plansDb.add({ id: 'plan_s2', type: 'single', auto: true, title: 'Silver Channel', channelIds: ['ch_2'], perDay: true, price: 4, active: true });
  plansDb.add({ id: 'plan_off', type: 'single', auto: true, title: 'Hidden', channelIds: ['ch_off'], perDay: true, price: 4, active: true });
  plansDb.add({ id: 'plan_b', type: 'bundle', title: 'Everything', channelIds: ['ch_1', 'ch_2'], perDay: true, price: 12, active: true });
  const bot = setupBot();

  for (const data of ['menu_plans', 'menu_channels', 'plans_bundles', 'plans_by_channel']) {
    const ctx = fakeCtx();
    await bot.press(data, ctx);
    const b = ctx.buttons();
    assert.ok(b.includes('plan_view_plan_s2') && b.includes('plan_view_plan_b') && b.includes('plan_view_plan_pd'), data);
    assert.ok(!b.includes('plan_view_plan_off'), 'plans of inactive channels are not offered');
    assert.ok(!b.includes('plans_bundles') && !b.includes('plans_by_channel'), 'no separate sub-menus any more');
  }

  const ctx = fakeCtx();
  await bot.press('view_channel_ch_2', ctx);   // old button
  assert.match(ctx.last().text, /Silver Channel/);
  assert.ok(ctx.buttons().includes('plan_days_plan_s2'));
});

test('every channel gets exactly one plan of its own, older channels included', () => {
  channelsDb.add({ id: 'ch_old', chatId: '-1010', title: 'Old fixed', price: 100, testPrice: 1, durationDays: 30, active: true });
  channelsDb.add({ id: 'ch_old2', chatId: '-1011', title: 'Old per day', price: 5, perDay: true, testPrice: 1, active: true });
  channelsDb.add({ id: 'ch_new', chatId: '-1012', title: 'No price yet', active: true });
  for (let i = 0; i < 2; i++) channelsDb.list().forEach(c => plansDb.ensureSinglePlan(c)); // running twice must not duplicate

  const fixed = plansDb.getSingleForChannel('ch_old');
  assert.deepStrictEqual([fixed.perDay, fixed.price, fixed.durationDays, fixed.auto], [undefined, 100, 30, true]);
  const perDay = plansDb.getSingleForChannel('ch_old2');
  assert.deepStrictEqual([perDay.perDay, perDay.price, perDay.auto], [true, 5, true]);
  assert.strictEqual(plansDb.getSingleForChannel('ch_new'), null, 'no price -> nothing to sell yet');
  assert.strictEqual(plansDb.list().filter(p => p.channelIds[0] === 'ch_old').length, 1);
  assert.strictEqual(plansDb.getSingleForChannel('ch_1').id, 'plan_pd', 'an existing plan is reused, not duplicated');
});

test('renewing a purchase made through the old Channels menu uses that channel\'s plan', async () => {
  walletsDb.addTransaction(USER, 500, 'recharge', {});
  const [s] = subsDb.startGroup([{ channelId: 'ch_1', chatId: '-1001', linkId: 'l1' }], USER, 4, null); // no plan id
  const bot = setupBot();
  const ctx = fakeCtx();
  await bot.press(`sub_renew_${s.groupId}`, ctx);
  assert.match(ctx.last().text, /40/, '4 days x 10 stars, same length as before');
  assert.ok(ctx.buttons().includes('plan_buy_plan_pd_d4'));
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

test('adding a channel creates its per-day plan; bundles are the only plans an admin adds', async () => {
  const { setState, getState } = require('../src/state');
  const bot = fakeBot();
  require('../src/handlers/admin/channelManage').register(bot);
  require('../src/handlers/admin/planManage').register(bot);
  const ctx = fakeCtx();
  ctx.from = { id: 1 };
  ctx.answerCbQuery = async () => {};
  clearState(1);

  setState(1, 'admin_add_channel_testprice', { chatId: '-100999', title: 'New Ch', price: 7 });
  await bot.type('1', ctx);
  const channel = channelsDb.listActive().find(c => c.title === 'New Ch');
  assert.ok(channel);
  assert.ok(!channel.price && !channel.durationDays, 'the channel itself carries no price');
  const plan = plansDb.getSingleForChannel(channel.id);
  assert.deepStrictEqual([plan.perDay, plan.price, plan.testPrice, plan.auto, plan.durationDays], [true, 7, 1, true, undefined]);
  assert.match(ctx.last().text, /per day/);
  assert.strictEqual(getState(1), null);

  await bot.press('admin_channels', ctx);
  assert.match(ctx.last().extra.reply_markup.inline_keyboard.flat().map(b => b.text).join(' '), /New Ch — 7⭐ per day/);
  await bot.press(`admin_ch_${channel.id}`, ctx);
  const buttons = ctx.last().extra.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(buttons.includes(`admin_plan_edit_price_${plan.id}`) && !buttons.some(b => b.includes('duration')));

  await bot.press('admin_plans', ctx);
  assert.ok(!ctx.last().text.includes('New Ch'), 'the channel plan is edited from the channel screen');
  assert.ok(!ctx.buttons().includes('admin_plan_add_single'), 'no more single-plan wizard');

  await bot.press(`admin_ch_delyes_${channel.id}`, ctx);
  assert.strictEqual(plansDb.getSingleForChannel(channel.id), null, 'deleting a channel removes its plan');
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
