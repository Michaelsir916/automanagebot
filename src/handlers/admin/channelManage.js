const { Markup } = require('telegraf');
const channelsDb = require('../../db/channels');
const plansDb = require('../../db/plans');
const adminsDb = require('../../db/admins');
const auditDb = require('../../db/audit');
const access = require('../../services/access');
const { genId } = require('../../utils/ids');
const { escapeHtml } = require('../../utils/format');
const { setState, getState, clearState } = require('../../state');
const { btnPrimary, btnSuccess, btnDanger } = require('../../utils/keyboards');

function requirePerm(ctx, perm) {
  return adminsDb.hasPermission(ctx.from.id, perm);
}

// Plain-language result of a permission check.
function describeCheck(check, title = '') {
  if (check.error) {
    return `⚠️ Could not check this chat: ${escapeHtml(check.error)}\n\nMake sure the chat ID is correct and the bot has been added to the chat.`;
  }
  if (check.ok) {
    return `✅ Bot permissions look good${check.type ? ` (${escapeHtml(check.type)})` : ''}: it can create invite links and remove members.`;
  }
  return `⚠️ The bot is missing permissions in <b>${escapeHtml(title || check.title || 'this chat')}</b>:\n` +
    check.missing.map(m => `• ${escapeHtml(m)}`).join('\n') +
    '\n\nOpen the channel → Administrators → the bot, enable them, then try again.';
}

// "7⭐ per day" / "100⭐ / 30 day(s)" for the channel's own plan.
function priceLabel(plan) {
  if (!plan) return 'no price set';
  if (plan.perDay) return `${plan.price}⭐ per day`;
  return `${plan.price}⭐ / ${plan.durationDays > 0 ? `${plan.durationDays} day(s)` : 'lifetime'}`;
}

// Members see this text when they tap the channel. It is stored on the
// channel's own plan, because the plan card is what members actually open.
const MAX_DESC = 300;

function cleanDescription(raw) {
  return String(raw || '').replace(/[<>]/g, '').replace(/\r/g, '').trim().slice(0, MAX_DESC);
}

// Callback data is matched with anchored patterns. Unanchored patterns let the
// generic "channel detail" handler swallow every other admin_ch_* button.
function register(bot) {
  bot.action('admin_channels', async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx, 'manage_channels')) return;
    const list = channelsDb.list();
    const rows = list.map(c => [
      btnPrimary(`${c.active ? '🟢' : '🔴'} ${c.title} — ${priceLabel(plansDb.getSingleForChannel(c.id))}`, `admin_ch_${c.id}`)
    ]);
    rows.push([btnSuccess('➕ Add Channel', 'admin_ch_add')]);
    rows.push([Markup.button.callback('⬅️ Back', 'admin_back')]);
    await ctx.reply('📢 <b>Channels</b>', { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
  });

  bot.action('admin_ch_add', async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx, 'manage_channels')) return;
    setState(ctx.from.id, 'admin_add_channel_id');
    await ctx.reply(
      "Send the channel's numeric chat ID (e.g. -1001234567890).\n\n" +
      '⚠️ The bot must already be an admin in that channel, with permission to invite users via link and ban/restrict members. I will check this for you.'
    );
  });

  bot.action(/^admin_ch_(ch_\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx, 'manage_channels')) return;
    const channel = channelsDb.getById(ctx.match[1]);
    if (!channel) return ctx.reply('Channel not found.');
    const plan = plansDb.getSingleForChannel(channel.id);
    await ctx.reply(
      `📢 <b>${escapeHtml(channel.title)}</b>\n` +
      `Chat ID: ${channel.chatId}\n` +
      `Price: ${priceLabel(plan)}${plan && plan.perDay ? ' (members choose the days)' : ''}\n` +
      (plan ? `Test price (admins): ${plan.testPrice}⭐\n` : '') +
      (plan && plan.description ? `Description: ${escapeHtml(plan.description)}\n` : '') +
      `Status: ${channel.active ? 'Active 🟢' : 'Inactive 🔴'}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [btnPrimary('🔍 Check bot permissions', `admin_ch_check_${channel.id}`)],
          ...(plan ? [
            [btnPrimary(plan.description ? '📝 Edit Description' : '📝 Add Description', `admin_ch_desc_${channel.id}`)],
            [btnPrimary(plan.perDay ? '✏️ Edit Price per Day' : '✏️ Edit Price', `admin_plan_edit_price_${plan.id}`)],
            [btnPrimary('🧪 Edit Test Price', `admin_plan_edit_testprice_${plan.id}`)],
            [btnPrimary('📏 Day rules', `admin_plan_rules_${plan.id}`)],
            ...(plan.perDay ? [] : [[
              btnPrimary('📅 Edit Duration', `admin_plan_edit_duration_${plan.id}`),
              btnPrimary('🔄 Switch to per-day', `admin_plan_perday_${plan.id}`)
            ]])
          ] : []),
          [channel.active ? btnDanger('⏸ Deactivate', `admin_ch_toggle_${channel.id}`) : btnSuccess('▶️ Activate', `admin_ch_toggle_${channel.id}`)],
          [btnDanger('🗑 Delete', `admin_ch_delete_${channel.id}`)],
          [Markup.button.callback('⬅️ Back', 'admin_channels')]
        ])
      }
    );
  });

  bot.action(/^admin_ch_desc_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx, 'manage_channels')) return;
    const channel = channelsDb.getById(ctx.match[1]);
    if (!channel) return ctx.reply('Channel not found.');
    const plan = plansDb.getSingleForChannel(channel.id);
    if (!plan) return ctx.reply('This channel has no plan yet, so there is nothing to describe.');
    setState(ctx.from.id, 'admin_ch_edit_desc', { channelId: channel.id });
    await ctx.reply(
      `📝 Send a short description of what is inside <b>${escapeHtml(channel.title)}</b> (max ${MAX_DESC} characters).\n` +
      'Members will see it when they tap the channel.' +
      (plan.description ? '\n\nSend <code>-</code> to remove the current description.' : ''),
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('Cancel', `admin_ch_${channel.id}`)]])
      }
    );
  });

  bot.action(/^admin_ch_check_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx, 'manage_channels')) return;
    const channel = channelsDb.getById(ctx.match[1]);
    if (!channel) return ctx.reply('Channel not found.');
    const check = await access.checkBotPermissions(ctx.telegram, channel.chatId);
    await ctx.reply(describeCheck(check, channel.title), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', `admin_ch_${channel.id}`)]])
    });
  });

  bot.action(/^admin_ch_toggle_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx, 'manage_channels')) return;
    const channel = channelsDb.getById(ctx.match[1]);
    if (!channel) return;
    channelsDb.update(channel.id, { active: !channel.active });
    auditDb.add(ctx.from.id, 'channel', `${channel.title} ${!channel.active ? 'activated' : 'deactivated'}`);
    await ctx.reply(`Channel is now ${!channel.active ? 'Active 🟢' : 'Inactive 🔴'}.`);
  });

  // Deleting asks for confirmation first.
  bot.action(/^admin_ch_delete_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx, 'manage_channels')) return;
    const channel = channelsDb.getById(ctx.match[1]);
    if (!channel) return ctx.reply('Channel not found.');
    await ctx.reply(
      `🗑 Delete <b>${escapeHtml(channel.title)}</b>?\n\nExisting subscriptions keep their record, its own plan is removed, and bundles that include it will lose it. This cannot be undone.`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[btnDanger('Yes, delete', `admin_ch_delyes_${channel.id}`), btnPrimary('Cancel', `admin_ch_${channel.id}`)]])
      }
    );
  });

  bot.action(/^admin_ch_delyes_(\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!requirePerm(ctx, 'manage_channels')) return;
    const channel = channelsDb.getById(ctx.match[1]);
    if (!channel) return ctx.reply('Channel already deleted.');
    channelsDb.remove(channel.id);
    plansDb.removeSinglesOf(channel.id);
    auditDb.add(ctx.from.id, 'channel', `deleted ${channel.title}`);
    await ctx.reply('Channel deleted.');
  });

  bot.on('text', async (ctx, next) => {
    const state = getState(ctx.from.id);
    if (!state) return next();

    if (state.step === 'admin_add_channel_id') {
      if (!requirePerm(ctx, 'manage_channels')) return next();
      const chatId = ctx.message.text.trim();
      if (!/^-?\d+$/.test(chatId)) return ctx.reply('Invalid chat ID. Please send numbers only (can start with -).');
      if (channelsDb.getByChatId(chatId)) {
        clearState(ctx.from.id);
        return ctx.reply('This channel is already added.');
      }
      const check = await access.checkBotPermissions(ctx.telegram, chatId);
      if (!check.ok) {
        // Keep the wizard open so the admin can fix the permissions and resend the ID.
        return ctx.reply(describeCheck(check), { parse_mode: 'HTML' });
      }
      setState(ctx.from.id, 'admin_add_channel_title', { chatId, suggestedTitle: check.title });
      return ctx.reply(
        `${describeCheck(check)}\n\nSend a display title for this channel` +
        (check.title ? ` (or send . to use "${escapeHtml(check.title)}"):` : ':'),
        { parse_mode: 'HTML' }
      );
    }

    if (state.step === 'admin_add_channel_title') {
      let title = ctx.message.text.trim();
      if (title === '.' && state.data.suggestedTitle) title = state.data.suggestedTitle;
      title = title.replace(/[<>&]/g, '').slice(0, 64);
      if (!title) return ctx.reply('Please send a non-empty title.');
      setState(ctx.from.id, 'admin_add_channel_price', { ...state.data, title });
      return ctx.reply('Send the price PER DAY in Stars ⭐ (whole number). Members choose how many days they want, so you never set a length.');
    }

    if (state.step === 'admin_add_channel_price') {
      const price = parseInt(ctx.message.text.trim(), 10);
      if (!Number.isInteger(price) || price < 1) return ctx.reply('Invalid price. Send a whole number ⭐.');
      setState(ctx.from.id, 'admin_add_channel_testprice', { ...state.data, price });
      return ctx.reply('Send the TEST price in Stars ⭐ for admins (a flat price for any number of days, e.g. 1):');
    }

    if (state.step === 'admin_ch_edit_desc') {
      if (!requirePerm(ctx, 'manage_channels')) return next();
      const channel = channelsDb.getById(state.data.channelId);
      const plan = channel && plansDb.getSingleForChannel(channel.id);
      if (!plan) { clearState(ctx.from.id); return ctx.reply('Channel not found.'); }
      const raw = ctx.message.text.trim();
      const description = raw === '-' ? '' : cleanDescription(raw);
      if (raw !== '-' && !description) return ctx.reply('Please send some text, or - to remove the description.');
      plansDb.update(plan.id, { description });
      clearState(ctx.from.id);
      auditDb.add(ctx.from.id, 'channel', `${channel.title} description ${description ? 'updated' : 'removed'}`);
      return ctx.reply(
        description ? `✅ Description saved:\n\n${escapeHtml(description)}` : '✅ Description removed.',
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', `admin_ch_${channel.id}`)]])
        }
      );
    }

    if (state.step === 'admin_add_channel_testprice') {
      const testPrice = parseInt(ctx.message.text.trim(), 10);
      clearState(ctx.from.id);
      if (!Number.isInteger(testPrice) || testPrice < 0) return ctx.reply('Invalid test price. Please start over from Manage Channels.');
      const channel = channelsDb.add({
        id: genId('ch'),
        chatId: state.data.chatId,
        title: state.data.title,
        welcomeMessage: '',
        active: true,
        createdAt: new Date().toISOString(),
        createdBy: ctx.from.id
      });
      // The channel is sold through its own plan: one price per day, members choose the days.
      plansDb.add({
        id: genId('plan'), type: 'single', auto: true, title: channel.title, channelIds: [channel.id],
        perDay: true, price: state.data.price, testPrice, active: true,
        createdAt: new Date().toISOString(), createdBy: ctx.from.id
      });
      auditDb.add(ctx.from.id, 'channel', `added ${channel.title} (${channel.chatId}) ${state.data.price}⭐/day`);
      return ctx.reply(
        `✅ Channel added: ${channel.title} (${state.data.price}⭐ per day / test ${testPrice}⭐). Members choose the number of days.`,
        Markup.inlineKeyboard([[btnPrimary('📝 Add Description', `admin_ch_desc_${channel.id}`)]])
      );
    }

    return next();
  });
}

module.exports = { register, describeCheck };
