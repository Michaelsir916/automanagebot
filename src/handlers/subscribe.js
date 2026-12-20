const { Markup } = require('telegraf');
const { createRecent } = require('../utils/recent');
const plansDb = require('../db/plans');
const channelsDb = require('../db/channels');
const linksDb = require('../db/links');
const subscriptionsDb = require('../db/subscriptions');
const removedMembersDb = require('../db/removedMembers');
const walletsDb = require('../db/wallets');
const bansDb = require('../db/bans');
const usersDb = require('../db/users');
const couponsDb = require('../db/coupons');
const access = require('../services/access');
const { creditBackToWallet } = require('../services/refunds');
const { setState, getState, clearState, setCoupon, getCoupon, clearCoupon } = require('../state');
const { btn, btnPrimary, btnSuccess, btnDanger, navRow } = require('../utils/keyboards');
const { t } = require('../utils/i18n');
const { escapeHtml, fmtDate, fmtNum, timeLeft } = require('../utils/format');
const { quote, parseDays, limitsFor, quickDaysFor, purchaseBlock } = require('../services/pricing');
const { popularPlanId } = require('../services/popularity');
const settingsDb = require('../db/settings');

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };


function durationLabel(userId, days) {
  if (!(days > 0)) return 'Lifetime ♾';
  return `${days} day(s)`;
}

// A laggy client can still show an old "Confirm" button after the purchase
// already went through. Remember finished purchases for a short while and
// refuse to repeat the same one.
const recentBuys = createRecent(25 * 1000);

function channelTitles(channelIds) {
  return channelIds
    .map(id => escapeHtml((channelsDb.getById(id) || { title: '?' }).title))
    .join(' + ');
}

function planIcon(plan) {
  return plan.type === 'bundle' ? '📦' : '📢';
}

// What the user would pay RIGHT NOW (renewal discount included).
function listLabel(userId, plan, popularId = null) {
  const icon = plan.oncePerUser ? '🎁' : planIcon(plan);
  const tag = popularId && plan.id === popularId ? '🔥 ' : '';
  if (plan.perDay) return `${tag}${icon} ${plan.title} — ${fmtNum(plan.price)}⭐/day`;
  const q = quote(plan, userId, null);
  const price = q.final === 0 ? 'FREE' : `${fmtNum(q.final)}⭐`;
  return `${tag}${icon} ${plan.title} — ${price} / ${durationLabel(userId, plan.durationDays)}`;
}

// Approximate rupee value, shown only when the admin has set up UPI pricing
// (the Stars-per-rupee rate is theirs; without it we would be guessing).
function rupeeHint(stars) {
  const s = settingsDb.load();
  if (!s.upiEnabled || !(s.upiStarsPerRupee > 0)) return '';
  return ` (≈ ₹${fmtNum(Math.round(stars / s.upiStarsPerRupee))})`;
}

// Example totals for a per-day plan, e.g. "7 days = 70⭐ · 15 days = 150⭐".
function dayExamples(plan) {
  const { min, max } = limitsFor(plan);
  const picks = [7, 15, 30].filter(d => d >= min && d <= max);
  return picks.map(d => `${d} days = ${fmtNum(plan.price * d)}⭐${rupeeHint(plan.price * d)}`).join(' · ');
}

function discountBlock(userId, q) {
  if (!q.renewOff && !q.couponOff) return t(userId, 'price_plain', { price: fmtNum(q.final) });
  let lines = '';
  if (q.renewOff) lines += t(userId, 'disc_renew', { off: fmtNum(q.renewOff) });
  if (q.couponOff) lines += t(userId, 'disc_coupon', { code: escapeHtml(q.coupon.code), off: fmtNum(q.couponOff) });
  return t(userId, 'price_discount', { base: fmtNum(q.base), lines, final: fmtNum(q.final) });
}

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

function planCardScreen(userId, plan, notice = '') {
  const couponCode = getCoupon(userId, plan.id);
  let q = quote(plan, userId, couponCode);
  if (couponCode && q.couponError) {
    clearCoupon(userId, plan.id);
    notice = t(userId, `coupon_${q.couponError}`) + '\n\n' + notice;
    q = quote(plan, userId, null);
  }

  const extending = subscriptionsDb.findActiveGroupByPlan(userId, plan.id);
  const trialBlocked = plan.oncePerUser && usersDb.hasUsedTrial(userId, plan.id);

  const text =
    (notice ? notice + '\n' : '') +
    t(userId, 'plan_card', {
      icon: planIcon(plan),
      title: escapeHtml(plan.title),
      trial: plan.oncePerUser ? t(userId, 'trial_tag') : '',
      desc: plan.description ? `${escapeHtml(plan.description)}\n\n` : '',
      channels: channelTitles(plan.channelIds),
      duration: plan.perDay ? t(userId, 'duration_choose', limitsFor(plan)) : durationLabel(userId, plan.durationDays),
      priceBlock: plan.perDay ? t(userId, 'price_per_day', { price: fmtNum(plan.price) }) : discountBlock(userId, q),
      balance: fmtNum(walletsDb.getBalance(userId))
    }) +
    (trialBlocked ? `\n\n${t(userId, 'trial_used')}` : '');

  const rows = [];
  if (!trialBlocked) {
    rows.push([plan.perDay
      ? btnSuccess(t(userId, extending ? 'btn_extend_days' : 'btn_choose_days'), `plan_days_${plan.id}`)
      : btnSuccess(t(userId, extending ? 'btn_renew_extend' : 'btn_unlock', { price: fmtNum(q.final) }), `plan_confirm_${plan.id}`)]);
    if (!q.isTest && !plan.oncePerUser) {
      rows.push([q.coupon
        ? btnDanger(t(userId, 'btn_remove_coupon'), `plan_coupon_rm_${plan.id}`)
        : btn(t(userId, 'btn_coupon'), `plan_coupon_${plan.id}`)]);
    }
  }
  rows.push(navRow('menu_plans', t(userId, 'back'), t(userId, 'home')));
  return { text, kb: Markup.inlineKeyboard(rows) };
}

async function showPlanCard(ctx, plan, notice = '') {
  const { text, kb } = planCardScreen(ctx.from.id, plan, notice);
  return ctx.reply(text, { parse_mode: 'HTML', ...kb });
}

// Per-day plans: the member decides how long they want.
async function askDays(ctx, plan) {
  const userId = ctx.from.id;
  setState(userId, 'awaiting_days', { planId: plan.id });
  const { min, max } = limitsFor(plan);
  const quick = quickDaysFor(plan).map(d => btn(t(userId, 'btn_quick_days', { days: d }), `plan_pick_${plan.id}_${d}`));
  const quickRows = [];
  for (let i = 0; i < quick.length; i += 3) quickRows.push(quick.slice(i, i + 3));
  return ctx.reply(t(userId, 'ask_days', { min, max, price: fmtNum(plan.price), examples: dayExamples(plan) }), {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([...quickRows, [btn(t(userId, 'cancel'), `plan_view_${plan.id}`)]])
  });
}

function blockMessage(userId, block) {
  if (block.reason === 'after_expiry') return t(userId, 'blocked_after_expiry', { date: fmtDate(block.until) });
  return t(userId, 'blocked_max_total', { max: block.maxTotal, remaining: block.remaining, allowed: block.allowed });
}

// Confirm screen: shows exactly what will be charged and the balance after.
// `days` is the member's choice for per-day plans (asked first when missing).
async function showConfirm(ctx, plan, days = null) {
  const userId = ctx.from.id;
  if (bansDb.isBanned(userId)) {
    return ctx.reply(t(userId, 'banned'), Markup.inlineKeyboard([navRow('menu_plans', t(userId, 'back'), t(userId, 'home'))]));
  }
  if (!plan || !plan.active) {
    return ctx.reply(t(userId, 'plan_unavailable'), Markup.inlineKeyboard([navRow('menu_plans', t(userId, 'back'), t(userId, 'home'))]));
  }
  if (plan.oncePerUser && usersDb.hasUsedTrial(userId, plan.id)) {
    return ctx.reply(t(userId, 'trial_used'), Markup.inlineKeyboard([navRow('menu_plans', t(userId, 'back'), t(userId, 'home'))]));
  }

  const chosen = plan.perDay ? parseDays(days, plan) : null;
  if (plan.perDay && !chosen) return askDays(ctx, plan);

  const block = purchaseBlock(plan, userId, plan.perDay ? chosen : plan.durationDays);
  if (block) {
    return ctx.reply(blockMessage(userId, block), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([navRow(`plan_view_${plan.id}`, t(userId, 'back'), t(userId, 'home'))])
    });
  }

  const couponCode = getCoupon(userId, plan.id);
  let q = quote(plan, userId, couponCode, chosen);
  let notice = '';
  if (couponCode && q.couponError) {
    clearCoupon(userId, plan.id);
    notice = t(userId, `coupon_${q.couponError}`) + '\n\n';
    q = quote(plan, userId, null, chosen);
  }
  const balance = walletsDb.getBalance(userId);

  if (balance < q.final) {
    return ctx.reply(
      notice + t(userId, 'insufficient', { price: fmtNum(q.final), balance: fmtNum(balance), short: fmtNum(q.final - balance) }),
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [btnSuccess(t(userId, 'btn_recharge_now'), 'wallet_recharge')],
          navRow(`plan_view_${plan.id}`, t(userId, 'back'), t(userId, 'home'))
        ])
      }
    );
  }

  const extending = !!subscriptionsDb.findActiveGroupByPlan(userId, plan.id);
  let lines = '';
  if (q.renewOff) lines += t(userId, 'disc_renew', { off: fmtNum(q.renewOff) });
  if (q.couponOff) lines += t(userId, 'disc_coupon', { code: escapeHtml(q.coupon.code), off: fmtNum(q.couponOff) });

  return ctx.reply(
    notice + t(userId, 'confirm_title', {
      icon: planIcon(plan), title: escapeHtml(plan.title),
      duration: durationLabel(userId, q.days), lines,
      final: fmtNum(q.final), balance: fmtNum(balance), after: fmtNum(balance - q.final),
      note: t(userId, extending ? 'confirm_note_extend' : 'confirm_note_new')
    }),
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [btnSuccess(t(userId, 'confirm'), `plan_buy_${plan.id}${plan.perDay ? `_d${chosen}` : ''}`), btnDanger(t(userId, 'cancel'), `plan_view_${plan.id}`)]
      ])
    }
  );
}

// ---------------------------------------------------------------------------
// Fulfilment
// ---------------------------------------------------------------------------

// Creates invite links + subscription records for every channel of the plan.
// All-or-nothing: if any channel fails, every link created so far is revoked
// and the error is thrown so the caller can refund exactly once.
// The price is spread over the bundle's links so a per-link refund (link
// misuse) can never pay back more than one channel's share.
async function fulfillPlanPurchase(telegram, plan, userId, pricePaid, purchaseTxnId = null, days = plan.durationDays) {
  const channels = plan.channelIds.map(id => channelsDb.getById(id)).filter(Boolean);
  const linkPrice = channels.length ? Math.round((pricePaid / channels.length) * 100) / 100 : 0;
  const created = [];
  try {
    for (const channel of channels) {
      const { record, invite } = await access.issueLink(telegram, channel, userId, {
        type: 'plan', price: linkPrice, namePrefix: `plan-${plan.id}`
      });
      created.push({ channel, record, invite });
    }

    const entries = created.map(c => ({
      channelId: c.channel.id, chatId: c.channel.chatId, linkId: c.record.id,
      inviteLink: c.invite.invite_link, title: c.channel.title
    }));
    let subs = [];
    if (entries.length && days > 0) {
      subs = subscriptionsDb.startGroup(
        entries.map(e => ({ channelId: e.channelId, chatId: e.chatId, linkId: e.linkId })),
        userId, days, plan.id, { purchaseTxnId, pricePaid }
      );
    }
    // Paying again always clears any earlier expiry block - only once everything succeeded.
    for (const c of created) removedMembersDb.remove(c.channel.id, userId);
    return { entries, subs };
  } catch (err) {
    for (const c of created) {
      linksDb.update(c.record.id, { status: 'revoked' });
      access.enqueueRevoke({ chatId: c.channel.chatId, inviteLink: c.invite.invite_link, linkId: c.record.id });
    }
    throw err;
  }
}

async function doPurchase(ctx, plan, days = null) {
  const userId = ctx.from.id;
  const back = Markup.inlineKeyboard([navRow('menu_plans', t(userId, 'back'), t(userId, 'home'))]);

  if (bansDb.isBanned(userId)) return ctx.reply(t(userId, 'banned'), back);
  if (!plan || !plan.active) return ctx.reply(t(userId, 'plan_unavailable'), back);
  if (plan.oncePerUser && usersDb.hasUsedTrial(userId, plan.id)) return ctx.reply(t(userId, 'trial_used'), back);

  const chosen = plan.perDay ? parseDays(days, plan) : null;
  if (plan.perDay && !chosen) return askDays(ctx, plan);

  const repeatKey = `${userId}:${plan.id}`;
  if (recentBuys.has(repeatKey)) {
    // Same purchase just completed - don't charge twice, show subscriptions.
    const { text, kb } = mySubsScreen(userId);
    return ctx.reply(text, { parse_mode: 'HTML', ...kb });
  }

  const block = purchaseBlock(plan, userId, plan.perDay ? chosen : plan.durationDays);
  if (block) return ctx.reply(blockMessage(userId, block), { parse_mode: 'HTML', ...back });

  const couponCode = getCoupon(userId, plan.id);
  const q = quote(plan, userId, couponCode, chosen);
  if (couponCode && q.couponError) {
    // Coupon went bad between confirm and buy: show the corrected price
    // instead of silently charging a different amount.
    clearCoupon(userId, plan.id);
    return showConfirm(ctx, plan, chosen);
  }

  const extendGroup = subscriptionsDb.findActiveGroupByPlan(userId, plan.id);

  // ONE atomic check+debit. A double tap, or two devices, can never spend
  // the same balance twice.
  const debited = walletsDb.tryDebit(userId, q.final, extendGroup ? 'plan_renew' : 'plan_purchase', {
    planId: plan.id, planTitle: plan.title, channelIds: plan.channelIds.slice(), days: q.days,
    couponCode: q.coupon ? q.coupon.code : undefined
  });
  if (!debited) return showConfirm(ctx, plan, chosen); // shows the "insufficient" screen
  const txn = debited.transactions[debited.transactions.length - 1];
  recentBuys.mark(repeatKey);

  const receipt = t(userId, 'receipt_purchase', {
    id: txn.id, amount: fmtNum(q.final), balance: fmtNum(debited.balance), date: fmtDate(new Date())
  });

  const finishBookkeeping = () => {
    if (q.coupon) couponsDb.consume(q.coupon.code, userId);
    clearCoupon(userId, plan.id);
    if (plan.oncePerUser) usersDb.markTrialUsed(userId, plan.id);
  };

  // ----- Extend an existing active subscription -----
  if (extendGroup) {
    const touched = subscriptionsDb.renewGroup(extendGroup.groupId, q.days);
    finishBookkeeping();
    const newExpiry = touched[0] ? touched[0].expiresAt : new Date();
    return ctx.reply(
      t(userId, 'extended', { title: escapeHtml(plan.title), date: fmtDate(newExpiry) }) + receipt,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [btnPrimary(t(userId, 'btn_my_subs'), 'menu_subs'), btn(t(userId, 'home'), 'menu_main')]
        ])
      }
    );
  }

  // ----- Fresh purchase: create links -----
  let result;
  try {
    result = await fulfillPlanPurchase(ctx.telegram, plan, userId, q.final, txn.id, q.days);
    if (result.entries.length === 0) throw new Error('no channels available');
  } catch (err) {
    console.error('[subscribe] purchase failed:', err.message);
    // Charged but not delivered: pay back exactly once (keyed by the charge).
    creditBackToWallet({
      key: `purchase:${txn.id}`, userId, amount: q.final, type: 'plan_purchase_refund',
      reason: err.message === 'no channels available' ? 'no channels available' : 'fulfillment failed',
      meta: { planId: plan.id }
    });
    recentBuys.forget(repeatKey);
    return ctx.reply(t(userId, err.message === 'no channels available' ? 'no_channels_in_plan' : 'purchase_failed'), back);
  }

  const { entries, subs } = result;
  finishBookkeeping();

  const linkLines = entries.map(e => `• <b>${escapeHtml(e.title)}</b>\n${e.inviteLink}`).join('\n\n');
  const expiry = subs.length
    ? t(userId, 'expiry_line', { date: fmtDate(subs[0].expiresAt) })
    : t(userId, 'lifetime_line');

  const rows = entries
    .filter(e => e.inviteLink)
    .map(e => [{ text: t(userId, 'btn_open_channel', { title: e.title }), url: e.inviteLink, style: 'success' }]);
  if (subs.length) rows.push([btnSuccess(t(userId, 'btn_enable_auto'), `autorenew_on_${subs[0].groupId}`)]);
  rows.push([btnPrimary(t(userId, 'btn_my_subs'), 'menu_subs'), btn(t(userId, 'home'), 'menu_main')]);

  // The purchase is stored. If sending the message fails the user can still
  // get fresh links from My Subscriptions -> Access links.
  try {
    return await ctx.reply(
      t(userId, 'unlocked', { title: escapeHtml(plan.title), links: linkLines, expiry }) + receipt,
      { parse_mode: 'HTML', ...NO_PREVIEW, ...Markup.inlineKeyboard(rows) }
    );
  } catch (err) {
    console.error('[subscribe] could not deliver purchase message:', err.message);
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// My subscriptions
// ---------------------------------------------------------------------------

function mySubsScreen(userId) {
  const now = new Date();
  const groups = new Map();
  subscriptionsDb.listByUser(userId)
    .filter(s => s.status === 'active' && new Date(s.expiresAt) > now)
    .forEach(s => {
      if (!groups.has(s.groupId)) groups.set(s.groupId, []);
      groups.get(s.groupId).push(s);
    });

  if (groups.size === 0) {
    return {
      text: t(userId, 'subs_title') + '\n\n' + t(userId, 'subs_none'),
      kb: Markup.inlineKeyboard([
        [btnSuccess(t(userId, 'btn_plans'), 'menu_plans')],
        navRow('menu_account', t(userId, 'back'), t(userId, 'home'))
      ])
    };
  }

  const blocks = [];
  const rows = [];
  let i = 0;
  for (const [groupId, members] of groups) {
    i += 1;
    if (i > 8) break;
    const plan = members[0].planId ? plansDb.getById(members[0].planId) : null;
    const titles = plan ? escapeHtml(plan.title) : channelTitles(members.map(m => m.channelId));
    const auto = members[0].autoRenew;
    blocks.push(`<b>${i}.</b> ` + t(userId, 'sub_card', {
      titles, expires: fmtDate(members[0].expiresAt), left: timeLeft(members[0].expiresAt, now),
      auto: t(userId, auto ? 'on' : 'off')
    }));
    const row = [];
    row.push(btnSuccess(`🔁 ${i}`, `sub_renew_${groupId}`));
    row.push(btn(`${t(userId, 'btn_get_links')} (${i})`, `sub_links_${groupId}`));
    if (members[0].planId) {
      row.push(auto
        ? btnDanger(`${t(userId, 'btn_disable_auto')} (${i})`, `subs_auto_off_${groupId}`)
        : btn(`${t(userId, 'btn_enable_auto')} (${i})`, `subs_auto_on_${groupId}`));
    }
    rows.push(row);
  }
  rows.push(navRow('menu_account', t(userId, 'back'), t(userId, 'home')));
  return {
    text: t(userId, 'subs_title') + '\n\n' + blocks.join('\n\n'),
    kb: Markup.inlineKeyboard(rows)
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

function listablePlans(filterFn) {
  return plansDb.listActive().filter(p => !p.oncePerUser).filter(filterFn);
}

function register(bot) {
  // One list for everything on sale: channels (single-channel plans) and bundles.
  const showPlansMenu = async ctx => {
    const userId = ctx.from.id;
    const plans = listablePlans(p =>
      p.type === 'bundle' || (channelsDb.getById(p.channelIds[0]) || {}).active);
    const popularId = popularPlanId();
    const rows = plans.map(p => [btnPrimary(listLabel(userId, p, popularId), `plan_view_${p.id}`)]);
    if (plansDb.listActiveTrials().length) rows.push([btnSuccess(t(userId, 'btn_trial'), 'plans_trials')]);
    rows.push([btnPrimary(t(userId, 'btn_my_subs'), 'menu_subs')]);
    rows.push([btn(t(userId, 'home'), 'menu_main')]);
    await ctx.reply(t(userId, plans.length ? 'plans_title' : 'no_plans'), { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
  };
  bot.action('menu_plans', showPlansMenu);

  // Buttons from older versions of the bot (old chat messages) land on the same list or card.
  bot.action(/^(?:plans_by_channel|plans_bundles|plans_ch_\S+|menu_channels)$/, showPlansMenu);
  bot.action(/^(?:view_channel|chdays|unlock)_(ch_[a-z0-9]+)(?:_d\d+)?$/, async ctx => {
    const plan = plansDb.getSingleForChannel(ctx.match[1]);
    if (!plan || !plan.active) return showPlansMenu(ctx);
    await showPlanCard(ctx, plan);
  });

  bot.action('plans_trials', async ctx => {
    const userId = ctx.from.id;
    const trials = plansDb.listActiveTrials();
    if (trials.length === 0) {
      return ctx.reply(t(userId, 'no_bundles'), Markup.inlineKeyboard([navRow('menu_plans', t(userId, 'back'), t(userId, 'home'))]));
    }
    const rows = trials.map(p => [btnSuccess(listLabel(userId, p), `plan_view_${p.id}`)]);
    rows.push(navRow('menu_plans', t(userId, 'back'), t(userId, 'home')));
    await ctx.reply(t(userId, 'btn_trial'), Markup.inlineKeyboard(rows));
  });

  bot.action(/^plan_view_(\S+)$/, async ctx => {
    const userId = ctx.from.id;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan || !plan.active) {
      return ctx.reply(t(userId, 'plan_unavailable'), Markup.inlineKeyboard([navRow('menu_plans', t(userId, 'back'), t(userId, 'home'))]));
    }
    await showPlanCard(ctx, plan);
  });

  // ---------- Coupons ----------
  bot.action(/^plan_coupon_rm_(\S+)$/, async ctx => {
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return;
    clearCoupon(ctx.from.id, plan.id);
    await showPlanCard(ctx, plan, t(ctx.from.id, 'coupon_removed') + '\n');
  });

  bot.action(/^plan_coupon_(?!rm_)(\S+)$/, async ctx => {
    const userId = ctx.from.id;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return;
    setState(userId, 'awaiting_coupon', { planId: plan.id });
    await ctx.reply(t(userId, 'coupon_ask'), Markup.inlineKeyboard([[btn(t(userId, 'cancel'), `plan_view_${plan.id}`)]]));
  });

  bot.on('text', async (ctx, next) => {
    const state = getState(ctx.from.id);
    if (!state || state.step !== 'awaiting_coupon') return next();
    const userId = ctx.from.id;
    const plan = plansDb.getById(state.data.planId);
    clearState(userId);
    if (!plan) return ctx.reply(t(userId, 'plan_unavailable'));

    const code = couponsDb.norm(ctx.message.text);
    const v = couponsDb.validate(code, userId, plan.id);
    if (!v.ok) {
      return ctx.reply(
        t(userId, `coupon_${v.reason}`),
        Markup.inlineKeyboard([[btn(t(userId, 'btn_coupon'), `plan_coupon_${plan.id}`)], navRow(`plan_view_${plan.id}`, t(userId, 'back'), t(userId, 'home'))])
      );
    }
    setCoupon(userId, plan.id, code);
    const { text, kb } = planCardScreen(userId, plan, t(userId, 'coupon_applied', { code: escapeHtml(code) }) + '\n');
    return ctx.reply(text, { parse_mode: 'HTML', ...kb });
  });

  // ---------- Purchase ----------
  bot.action(/^plan_days_(\S+)$/, async ctx => {
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan || !plan.active || !plan.perDay) return showConfirm(ctx, plan);
    await askDays(ctx, plan);
  });

  bot.action(/^plan_pick_(\S+)_(\d{1,3})$/, async ctx => {
    clearState(ctx.from.id);
    await showConfirm(ctx, plansDb.getById(ctx.match[1]), ctx.match[2]);
  });

  bot.on('text', async (ctx, next) => {
    const state = getState(ctx.from.id);
    if (!state || state.step !== 'awaiting_days') return next();
    const userId = ctx.from.id;
    const plan = plansDb.getById(state.data.planId);
    if (!plan) { clearState(userId); return ctx.reply(t(userId, 'plan_unavailable')); }
    const days = parseDays(ctx.message.text, plan);
    if (!days) return ctx.reply(t(userId, 'days_invalid', limitsFor(plan)));
    clearState(userId);
    return showConfirm(ctx, plan, days);
  });

  bot.action(/^plan_confirm_(\S+)$/, async ctx => {
    await showConfirm(ctx, plansDb.getById(ctx.match[1]));
  });

  bot.action(/^plan_buy_(\S+?)(?:_d(\d{1,3}))?$/, async ctx => {
    const plan = plansDb.getById(ctx.match[1]);
    // Show instant feedback: fulfilment talks to Telegram and can be slow.
    try { await ctx.editMessageText(t(ctx.from.id, 'processing')); } catch (e) { /* message may not be editable */ }
    try {
      await doPurchase(ctx, plan, ctx.match[2]);
    } catch (err) {
      console.error('[subscribe] unexpected purchase error:', err);
      await ctx.reply(
        t(ctx.from.id, 'err_slow'),
        Markup.inlineKeyboard([navRow('menu_subs', t(ctx.from.id, 'btn_my_subs'), t(ctx.from.id, 'home'))])
      );
    }
  });

  // ---------- My subscriptions ----------
  const showSubs = async ctx => {
    const { text, kb } = mySubsScreen(ctx.from.id);
    await ctx.reply(text, { parse_mode: 'HTML', ...kb });
  };
  bot.action('menu_subs', showSubs);
  bot.action('plans_my_subs', showSubs); // legacy button

  bot.action(/^sub_renew_(\S+)$/, async ctx => {
    const userId = ctx.from.id;
    const members = subscriptionsDb.listByGroup(ctx.match[1]).filter(s => String(s.userId) === String(userId));
    if (members.length === 0) return showSubs(ctx);
    // Older purchases made through the Channels menu have no plan record: use the channel's own plan.
    const plan = (members[0].planId && plansDb.getById(members[0].planId)) || plansDb.getSingleForChannel(members[0].channelId);
    if (plan && plan.active) return showConfirm(ctx, plan, members[0].periodDays); // same length as last time; they can change it on the plan screen
    await ctx.reply(t(userId, 'plan_unavailable'), Markup.inlineKeyboard([navRow('menu_subs', t(userId, 'back'), t(userId, 'home'))]));
  });

  // Fresh owner-locked links for an active subscription (links expire, and a
  // member who left or never joined needs a new one).
  bot.action(/^sub_links_(\S+)$/, async ctx => {
    const userId = ctx.from.id;
    const now = new Date();
    const members = subscriptionsDb.listByGroup(ctx.match[1])
      .filter(s => String(s.userId) === String(userId) && s.status === 'active' && new Date(s.expiresAt) > now);
    if (members.length === 0) {
      return ctx.reply(t(userId, 'links_none'), Markup.inlineKeyboard([navRow('menu_subs', t(userId, 'back'), t(userId, 'home'))]));
    }
    const lines = [];
    for (const m of members) {
      const channel = channelsDb.getById(m.channelId);
      if (!channel) continue;
      const title = escapeHtml(channel.title);
      try {
        let isMember = false;
        try {
          const cm = await ctx.telegram.getChatMember(m.chatId, userId);
          isMember = ['member', 'administrator', 'creator'].includes(cm.status);
        } catch (e) { /* unknown -> assume not a member and issue a link */ }
        if (isMember) { lines.push(t(userId, 'links_member', { title })); continue; }
        access.revokePendingLinks(m.channelId, userId);
        const { invite } = await access.issueLink(ctx.telegram, channel, userId, { type: 'plan', price: 0, namePrefix: 'relink' });
        lines.push(`• <b>${title}</b>\n${invite.invite_link}`);
      } catch (err) {
        console.error('[subscribe] relink failed:', err.message);
        lines.push(t(userId, 'links_failed', { title }));
      }
    }
    await ctx.reply(t(userId, 'links_title', { lines: lines.join('\n\n') }), {
      parse_mode: 'HTML', ...NO_PREVIEW,
      ...Markup.inlineKeyboard([navRow('menu_subs', t(userId, 'back'), t(userId, 'home'))])
    });
  });

  // Toggles from the My Subscriptions list: re-render the list.
  bot.action(/^subs_auto_(on|off)_(\S+)$/, async ctx => {
    const owned = subscriptionsDb.listByGroup(ctx.match[2]).some(s => String(s.userId) === String(ctx.from.id));
    if (owned) subscriptionsDb.setGroupAutoRenew(ctx.match[2], ctx.match[1] === 'on');
    await showSubs(ctx);
  });

  // Toggles from the purchase-success message (keep the links visible!):
  // flip only the button and explain in a separate message.
  bot.action(/^autorenew_on_(\S+)$/, async ctx => {
    const userId = ctx.from.id;
    const owned = subscriptionsDb.listByGroup(ctx.match[1]).some(s => String(s.userId) === String(userId));
    if (!owned) return;
    subscriptionsDb.setGroupAutoRenew(ctx.match[1], true);
    await ctx.editKeyboard(Markup.inlineKeyboard([
      [btnDanger(t(userId, 'btn_disable_auto'), `autorenew_off_${ctx.match[1]}`)],
      [btnPrimary(t(userId, 'btn_my_subs'), 'menu_subs'), btn(t(userId, 'home'), 'menu_main')]
    ]));
    await ctx.replyNew(t(userId, 'autorenew_on_msg'));
  });

  bot.action(/^autorenew_off_(\S+)$/, async ctx => {
    const userId = ctx.from.id;
    const owned = subscriptionsDb.listByGroup(ctx.match[1]).some(s => String(s.userId) === String(userId));
    if (!owned) return;
    subscriptionsDb.setGroupAutoRenew(ctx.match[1], false);
    await ctx.editKeyboard(Markup.inlineKeyboard([
      [btnSuccess(t(userId, 'btn_enable_auto'), `autorenew_on_${ctx.match[1]}`)],
      [btnPrimary(t(userId, 'btn_my_subs'), 'menu_subs'), btn(t(userId, 'home'), 'menu_main')]
    ]));
    await ctx.replyNew(t(userId, 'autorenew_off_msg'));
  });
}

module.exports = {
  register, fulfillPlanPurchase, showConfirm, showPlanCard, mySubsScreen, planCardScreen
};
