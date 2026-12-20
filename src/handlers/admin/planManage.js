const { Markup } = require('telegraf');
const plansDb = require('../../db/plans');
const channelsDb = require('../../db/channels');
const adminsDb = require('../../db/admins');
const auditDb = require('../../db/audit');
const { genId } = require('../../utils/ids');
const { setState, getState, clearState } = require('../../state');
const { btnPrimary, btnSuccess, btnDanger } = require('../../utils/keyboards');
const { limitsFor, quickDaysFor, MIN_DAYS, MAX_DAYS } = require('../../services/pricing');

function requirePerm(ctx) {
  return adminsDb.hasPermission(ctx.from.id, 'manage_plans');
}

function channelTitles(channelIds) {
  return channelIds
    .map(id => (channelsDb.getById(id) || { title: `(deleted: ${id})` }).title)
    .join(' + ');
}

function durationLabel(days) {
  return days > 0 ? `${days} day(s)` : 'lifetime';
}

function planSummaryLine(plan) {
  const icon = plan.type === 'bundle' ? '📦' : '🎟';
  const status = plan.active ? '🟢' : '🔴';
  return `${status} ${icon} ${plan.title} — ${plan.perDay ? `${plan.price}⭐ per day` : `${plan.price}⭐ / ${durationLabel(plan.durationDays)}`}`;
}

async function renderPlanList(ctx) {
  // A channel's own plan is priced from the Channels screen, so it is not listed here.
  const list = plansDb.list().filter(p => !p.auto);
  const lines = list.length
    ? list.map(p => `${planSummaryLine(p)}\n   → ${channelTitles(p.channelIds)}`).join('\n\n')
    : 'No bundles yet. Channels are priced from the Channels screen.';
  const rows = list.map(p => [btnPrimary(`${p.active ? '🟢' : '🔴'} ${p.title}`, `admin_plan_view_${p.id}`)]);
  rows.push([btnSuccess('➕ Add Bundle Plan', 'admin_plan_add_bundle')]);
  rows.push([Markup.button.callback('⬅️ Back', 'admin_back')]);
  await ctx.reply(`🎟 <b>Bundles & custom plans</b>\n\n${lines}`, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
}

function bundleSelectKeyboard(selected) {
  const rows = channelsDb.listActive().map(c => {
    const checked = selected.includes(c.id) ? '☑️' : '⬜️';
    return [Markup.button.callback(`${checked} ${c.title}`, `admin_plan_bundle_toggle_${c.id}`)];
  });
  rows.push([btnSuccess(`✅ Done (${selected.length} selected)`, 'admin_plan_bundle_done')]);
  rows.push([Markup.button.callback('⬅️ Cancel', 'admin_plans')]);
  return Markup.inlineKeyboard(rows);
}

// ---------- Day rules (per plan) ----------
function rulesText(plan) {
  const { min, max } = limitsFor(plan);
  const total = Number(plan.maxTotalDays) || 0;
  return (
    `📏 <b>Day rules</b> — ${plan.title}\n\n` +
    (plan.perDay
      ? `Minimum days: <b>${min}</b>\nMaximum days: <b>${max}</b>\nQuick-pick buttons: <b>${quickDaysFor(plan).join(', ')}</b>\n`
      : 'Fixed-length plan: minimum/maximum/quick-picks apply to per-day plans only.\n') +
    `Max total days per member: <b>${total > 0 ? total : 'no limit'}</b>\n` +
    `Top-up while active: <b>${plan.extendRule === 'after_expiry' ? 'not allowed (buy again after it ends)' : 'allowed (days are added)'}</b>`
  );
}

function rulesKeyboard(plan) {
  const rows = [];
  if (plan.perDay) {
    rows.push([btnPrimary('⬇️ Min days', `admin_plan_rule_min_${plan.id}`), btnPrimary('⬆️ Max days', `admin_plan_rule_max_${plan.id}`)]);
    rows.push([btnPrimary('🔘 Quick-pick days', `admin_plan_rule_quick_${plan.id}`)]);
  }
  rows.push([btnPrimary('🔒 Max total days', `admin_plan_rule_total_${plan.id}`)]);
  rows.push([btnPrimary(plan.extendRule === 'after_expiry' ? '🔁 Allow top-up while active' : '⛔ Block top-up while active', `admin_plan_rule_extend_${plan.id}`)]);
  rows.push([btnDanger('♻️ Reset all rules', `admin_plan_rule_reset_${plan.id}`)]);
  rows.push([Markup.button.callback('⬅️ Back', plan.auto ? 'admin_channels' : `admin_plan_view_${plan.id}`)]);
  return Markup.inlineKeyboard(rows);
}

async function showRules(ctx, plan) {
  return ctx.reply(rulesText(plan), { parse_mode: 'HTML', ...rulesKeyboard(plan) });
}

const RULE_PROMPTS = {
  min: `Send the MINIMUM days a member can buy (${MIN_DAYS}-${MAX_DAYS}):`,
  max: `Send the MAXIMUM days a member can buy (${MIN_DAYS}-${MAX_DAYS}):`,
  quick: 'Send the one-tap day buttons separated by spaces, e.g. <code>3 7 15 30</code> (up to 6). Send 0 to go back to the default.',
  total: 'Send the most days a member may hold in total (remaining + new), e.g. <code>60</code>. Send 0 for no limit.'
};

function register(bot) {
  bot.action(/^admin_plan_rules_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return ctx.reply('Plan not found.');
    await showRules(ctx, plan);
  });

  bot.action(/^admin_plan_rule_(min|max|quick|total)_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[2]);
    if (!plan) return ctx.reply('Plan not found.');
    setState(ctx.from.id, 'admin_plan_rule', { planId: plan.id, field: ctx.match[1] });
    await ctx.reply(RULE_PROMPTS[ctx.match[1]], { parse_mode: 'HTML' });
  });

  bot.action(/^admin_plan_rule_extend_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return ctx.reply('Plan not found.');
    const extendRule = plan.extendRule === 'after_expiry' ? 'extend' : 'after_expiry';
    const next = plansDb.update(plan.id, { extendRule });
    auditDb.add(ctx.from.id, 'plan', `${plan.title} top-up rule = ${extendRule}`);
    await showRules(ctx, next);
  });

  bot.action(/^admin_plan_rule_reset_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return ctx.reply('Plan not found.');
    const next = plansDb.update(plan.id, { minDays: null, maxDays: null, quickDays: null, maxTotalDays: null, extendRule: 'extend' });
    auditDb.add(ctx.from.id, 'plan', `${plan.title} day rules reset`);
    await showRules(ctx, next);
  });

  // ---------- Clone ----------
  bot.action(/^admin_plan_clone_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return ctx.reply('Plan not found.');
    const copy = { ...plan, id: genId('plan'), title: `${plan.title} (copy)`, active: false, createdAt: new Date().toISOString(), createdBy: ctx.from.id };
    delete copy.auto;
    plansDb.add(copy);
    auditDb.add(ctx.from.id, 'plan', `cloned ${plan.title}`);
    await ctx.reply('📑 Cloned with all prices and rules. The copy is inactive until you activate it.', {
      ...Markup.inlineKeyboard([[btnPrimary('Open the copy', `admin_plan_view_${copy.id}`)]])
    });
  });

  bot.action('admin_plans', async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    await renderPlanList(ctx);
  });

  // ---------- Add: bundle plan ----------
  bot.action('admin_plan_add_bundle', async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const list = channelsDb.listActive();
    if (list.length < 2) return ctx.reply('You need at least 2 active channels to make a bundle.');
    setState(ctx.from.id, 'admin_plan_bundle_title');
    await ctx.reply('Send a title for this bundle (e.g. "All Access"):');
  });

  bot.action(/admin_plan_bundle_toggle_(\S+)/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const state = getState(ctx.from.id);
    if (!state || state.step !== 'admin_plan_bundle_select') return;
    const channelId = ctx.match[1];
    const selected = state.data.selected.includes(channelId)
      ? state.data.selected.filter(id => id !== channelId)
      : [...state.data.selected, channelId];
    setState(ctx.from.id, 'admin_plan_bundle_select', { ...state.data, selected });
    await ctx.editMessageReplyMarkup(bundleSelectKeyboard(selected).reply_markup).catch(() => {});
  });

  bot.action('admin_plan_bundle_done', async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const state = getState(ctx.from.id);
    if (!state || state.step !== 'admin_plan_bundle_select') return;
    if (state.data.selected.length < 2) return ctx.reply('Select at least 2 channels first.');
    setState(ctx.from.id, 'admin_plan_bundle_price', { title: state.data.title, channelIds: state.data.selected });
    await ctx.reply('Send the bundle price PER DAY in Stars ⭐ (whole number). Members choose how many days they want; all channels expire together.');
  });

  // ---------- View / edit / delete ----------
  bot.action(/admin_plan_view_(\S+)/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return ctx.reply('Plan not found.');
    await ctx.reply(
      `${plan.type === 'bundle' ? '📦' : '🎟'} <b>${plan.title}</b>\n\n` +
      `Channels: ${channelTitles(plan.channelIds)}\n` +
      (plan.perDay ? `Price: ${plan.price}⭐ per day (members choose the days)\n` : `Price: ${plan.price}⭐\n`) +
      `Test price (admins): ${plan.testPrice}⭐\n` +
      (plan.perDay ? '' : `Duration: ${durationLabel(plan.durationDays)}\n`) +
      `Status: ${plan.active ? 'Active 🟢' : 'Inactive 🔴'}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [btnPrimary('✏️ Edit Title', `admin_plan_edit_title_${plan.id}`)],
          plan.perDay
            ? [btnPrimary('💰 Edit Price per Day', `admin_plan_edit_price_${plan.id}`)]
            : [btnPrimary('📅 Edit Duration', `admin_plan_edit_duration_${plan.id}`), btnPrimary('💰 Edit Price', `admin_plan_edit_price_${plan.id}`)],
          plan.perDay ? [] : [btnPrimary('🔄 Switch to per-day', `admin_plan_perday_${plan.id}`)],
          [btnPrimary('🧪 Edit Test Price', `admin_plan_edit_testprice_${plan.id}`)],
          [btnPrimary('📏 Day rules', `admin_plan_rules_${plan.id}`), btnPrimary('📑 Clone', `admin_plan_clone_${plan.id}`)],
          [plan.active ? btnDanger('⏸ Deactivate', `admin_plan_toggle_${plan.id}`) : btnSuccess('▶️ Activate', `admin_plan_toggle_${plan.id}`)],
          [btnDanger('🗑 Delete', `admin_plan_delete_${plan.id}`)],
          [Markup.button.callback('⬅️ Back', 'admin_plans')]
        ].filter(row => row.length))
      }
    );
  });

  bot.action(/admin_plan_perday_(\S+)/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    setState(ctx.from.id, 'admin_plan_edit_price', { planId: ctx.match[1], makePerDay: true });
    await ctx.reply('Send the price PER DAY in Stars ⭐ (whole number). Members will then choose how many days they want.');
  });

  bot.action(/admin_plan_edit_title_(\S+)/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    setState(ctx.from.id, 'admin_plan_edit_title', { planId: ctx.match[1] });
    await ctx.reply('Send the new title:');
  });
  bot.action(/admin_plan_edit_duration_(\S+)/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    setState(ctx.from.id, 'admin_plan_edit_duration', { planId: ctx.match[1] });
    await ctx.reply('Send the new duration in days (0 = lifetime):');
  });
  bot.action(/admin_plan_edit_price_(\S+)/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    setState(ctx.from.id, 'admin_plan_edit_price', { planId: ctx.match[1] });
    const plan = plansDb.getById(ctx.match[1]);
    await ctx.reply(plan && plan.perDay ? 'Send the new price PER DAY in Stars ⭐:' : 'Send the new price in Stars ⭐:');
  });
  bot.action(/admin_plan_edit_testprice_(\S+)/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    setState(ctx.from.id, 'admin_plan_edit_testprice', { planId: ctx.match[1] });
    await ctx.reply('Send the new TEST price in Stars ⭐ for admins:');
  });
  bot.action(/admin_plan_toggle_(\S+)/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return;
    plansDb.update(plan.id, { active: !plan.active });
    auditDb.add(ctx.from.id, 'plan', `${plan.title} ${!plan.active ? 'activated' : 'deactivated'}`);
    await ctx.reply(`Plan is now ${!plan.active ? 'Active 🟢' : 'Inactive 🔴'}.`);
  });
  // Deleting asks for confirmation first.
  bot.action(/^admin_plan_delete_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return ctx.reply('Plan not found.');
    await ctx.reply(
      `🗑 Delete plan <b>${plan.title}</b>? Existing subscribers keep access until their current expiry.`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[btnDanger('Yes, delete', `admin_plan_delyes_${plan.id}`), btnPrimary('Cancel', `admin_plan_view_${plan.id}`)]])
      }
    );
  });
  bot.action(/^admin_plan_delyes_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx)) return;
    const plan = plansDb.getById(ctx.match[1]);
    if (!plan) return ctx.reply('Plan already deleted.');
    plansDb.remove(plan.id);
    auditDb.add(ctx.from.id, 'plan', `deleted ${plan.title}`);
    await ctx.reply('🗑 Plan deleted. Existing subscribers keep access until their current expiry.');
  });

  // ---------- Free-text wizard steps ----------
  bot.on('text', async (ctx, next) => {
    const state = getState(ctx.from.id);
    if (!state) return next();

    if (state.step === 'admin_plan_rule') {
      const plan = plansDb.getById(state.data.planId);
      clearState(ctx.from.id);
      if (!plan) return ctx.reply('Plan not found.');
      const text = ctx.message.text.trim();
      const { min, max } = limitsFor(plan);
      const field = state.data.field;
      let patch = null;
      let error = null;

      if (field === 'quick') {
        if (text === '0') patch = { quickDays: null };
        else {
          const nums = Array.from(new Set(text.split(/[\s,]+/).map(Number)));
          if (!nums.length || nums.length > 6 || nums.some(n => !Number.isInteger(n) || n < min || n > max)) {
            error = `Send 1-6 whole numbers between ${min} and ${max}, or 0 to reset.`;
          } else patch = { quickDays: nums.sort((a, b) => a - b) };
        }
      } else {
        const n = Number(text);
        if (!/^\d{1,4}$/.test(text)) error = 'Send a whole number.';
        else if (field === 'total') {
          if (n > 3650) error = 'That is too large (max 3650).';
          else patch = { maxTotalDays: n || null };
        } else if (n < MIN_DAYS || n > MAX_DAYS) error = `Send a number from ${MIN_DAYS} to ${MAX_DAYS}.`;
        else if (field === 'min') {
          if (n > max) error = `Minimum cannot be above the maximum (${max}).`;
          else patch = { minDays: n };
        } else if (field === 'max') {
          if (n < min) error = `Maximum cannot be below the minimum (${min}).`;
          else patch = { maxDays: n };
        }
      }
      if (error) return ctx.reply(`⚠️ ${error}`, rulesKeyboard(plan));
      const next = plansDb.update(plan.id, patch);
      auditDb.add(ctx.from.id, 'plan', `${plan.title} rule ${field} = ${JSON.stringify(Object.values(patch)[0])}`);
      return showRules(ctx, next);
    }

    if (state.step === 'admin_plan_bundle_title') {
      const title = ctx.message.text.trim();
      setState(ctx.from.id, 'admin_plan_bundle_select', { title, selected: [] });
      return ctx.reply('Select the channels for this bundle, then tap Done:', bundleSelectKeyboard([]));
    }

    if (state.step === 'admin_plan_bundle_price') {
      const price = parseInt(ctx.message.text.trim(), 10);
      if (!Number.isInteger(price) || price < 1) return ctx.reply('Invalid price. Send a whole number ⭐.');
      setState(ctx.from.id, 'admin_plan_bundle_testprice', { ...state.data, price });
      return ctx.reply('Send the TEST price in Stars ⭐ for admins (a flat price for any number of days, e.g. 1):');
    }

    if (state.step === 'admin_plan_bundle_testprice') {
      const testPrice = parseInt(ctx.message.text.trim(), 10);
      clearState(ctx.from.id);
      if (!Number.isInteger(testPrice) || testPrice < 0) return ctx.reply('Invalid test price. Please start over.');
      const plan = plansDb.add({
        id: genId('plan'),
        type: 'bundle',
        title: state.data.title,
        channelIds: state.data.channelIds,
        perDay: true,
        price: state.data.price,
        testPrice,
        active: true,
        createdAt: new Date().toISOString(),
        createdBy: ctx.from.id
      });
      auditDb.add(ctx.from.id, 'plan', `created ${plan.title} ${plan.price}⭐`);
      return ctx.reply(`✅ Bundle created: ${planSummaryLine(plan)}\n   → ${channelTitles(plan.channelIds)}`, { parse_mode: 'HTML' });
    }

    if (state.step === 'admin_plan_edit_title') {
      const title = ctx.message.text.trim();
      clearState(ctx.from.id);
      plansDb.update(state.data.planId, { title });
      auditDb.add(ctx.from.id, 'plan', `${state.data.planId} title = ${title}`);
      return ctx.reply(`✅ Title updated to "${title}".`);
    }

    if (state.step === 'admin_plan_edit_duration') {
      const durationDays = parseFloat(ctx.message.text.trim());
      clearState(ctx.from.id);
      if (Number.isNaN(durationDays) || durationDays < 0) return ctx.reply('Invalid duration.');
      plansDb.update(state.data.planId, { durationDays });
      auditDb.add(ctx.from.id, 'plan', `${state.data.planId} duration = ${durationDays}`);
      return ctx.reply(`✅ Duration updated to ${durationLabel(durationDays)}.\n\nNote: only affects new purchases, not existing subscribers.`);
    }

    if (state.step === 'admin_plan_edit_price') {
      const price = parseInt(ctx.message.text.trim(), 10);
      clearState(ctx.from.id);
      if (!Number.isInteger(price) || price < 1) return ctx.reply('Invalid price.');
      if (state.data.makePerDay) {
        plansDb.update(state.data.planId, { price, perDay: true, durationDays: null });
        auditDb.add(ctx.from.id, 'plan', `${state.data.planId} switched to ${price}⭐ per day`);
        return ctx.reply(`✅ Now priced at ${price}⭐ per day. Members choose the days. Existing subscribers are not affected.`);
      }
      plansDb.update(state.data.planId, { price });
      auditDb.add(ctx.from.id, 'plan', `${state.data.planId} price = ${price}`);
      return ctx.reply(`✅ Price updated to ${price}⭐.`);
    }

    if (state.step === 'admin_plan_edit_testprice') {
      const testPrice = parseInt(ctx.message.text.trim(), 10);
      clearState(ctx.from.id);
      if (!Number.isInteger(testPrice) || testPrice < 0) return ctx.reply('Invalid price.');
      plansDb.update(state.data.planId, { testPrice });
      auditDb.add(ctx.from.id, 'plan', `${state.data.planId} test price = ${testPrice}`);
      return ctx.reply(`✅ Test price updated to ${testPrice}⭐.`);
    }

    return next();
  });
}

module.exports = { register };
