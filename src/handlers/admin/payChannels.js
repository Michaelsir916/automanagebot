const { Markup } = require('telegraf');
const payDb = require('../../db/channelPay');
const settingsDb = require('../../db/settings');
const adminsDb = require('../../db/admins');
const auditDb = require('../../db/audit');
const channelPayments = require('../../services/channelPayments');
const { genId } = require('../../utils/ids');
const { escapeHtml, fmtNum } = require('../../utils/format');
const { setState, getState, clearState } = require('../../state');
const { btnPrimary, btnSuccess, btnDanger } = require('../../utils/keyboards');

const can = ctx => adminsDb.hasPermission(ctx.from.id, 'manage_channels');

function describeCheck(check) {
  if (check.error) {
    return `⚠️ Could not check this chat: ${escapeHtml(check.error)}\n\nMake sure the chat ID is correct and the bot has been added to the channel.`;
  }
  if (check.ok) return '✅ Bot permissions look good: it can create invite links.';
  return `⚠️ Problem with <b>${escapeHtml(check.title || 'this chat')}</b>:\n` +
    check.missing.map(m => `• ${escapeHtml(m)}`).join('\n') +
    '\n\nOpen the channel → Administrators → the bot, enable them, then try again.';
}

// The chat ID from a forwarded channel post, or from a typed number.
function chatIdFromMessage(message) {
  const origin = message.forward_origin;
  if (origin && origin.type === 'channel' && origin.chat) return String(origin.chat.id);
  if (message.forward_from_chat && message.forward_from_chat.type === 'channel') return String(message.forward_from_chat.id);
  const typed = (message.text || '').trim();
  return /^-?\d+$/.test(typed) ? typed : null;
}

function register(bot) {
  bot.action('admin_paych', async ctx => {
    await ctx.answerCbQuery();
    if (!can(ctx)) return;
    const botOnly = settingsDb.get('rechargeMode') === 'bot';
    const rows = [[botOnly
      ? btnSuccess('🤖 Top-up: Bot only · tap for Channel', 'admin_paych_mode')
      : btnPrimary('📢 Top-up: Channel · tap for Bot only', 'admin_paych_mode')]];
    rows.push(...payDb.listChannels().map(c => [
      btnPrimary(`${c.active ? '🟢' : '🔴'} ${c.title} · ${payDb.listActiveSubsOfChannel(c.id).length} active`, `admin_paych_${c.id}`)
    ]));
    rows.push([btnSuccess('➕ Add Payment Channel', 'admin_paych_add')]);
    rows.push([Markup.button.callback('⬅️ Back', 'admin_back')]);
    await ctx.reply(
      '💳 <b>Payment Channels</b>\n\n' +
      'Wallet top-ups are paid as 1-month Stars subscriptions to these channels. ' +
      'The Stars arrive in the channel\'s own balance and the bot adds the same amount to the user\'s wallet.\n\n' +
      'One user can hold one subscription per channel, so add several channels if people top up more than once a month.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) }
    );
  });

  // Master switch: where new wallet top-ups are paid.
  bot.action('admin_paych_mode', async ctx => {
    await ctx.answerCbQuery();
    if (!can(ctx)) return;
    const next = settingsDb.get('rechargeMode') === 'bot' ? 'channel' : 'bot';
    settingsDb.set('rechargeMode', next);
    auditDb.add(ctx.from.id, 'settings', `top-up mode set to ${next}`);
    await ctx.reply(next === 'bot'
      ? '🤖 Top-ups are now paid <b>in the bot</b> (Stars invoice). Payment channels are not used for new top-ups; subscriptions already running in channels are still credited and renewed.'
      : '📢 Top-ups are now paid through the <b>payment channels</b> again.',
    { parse_mode: 'HTML' });
  });

  bot.action('admin_paych_add', async ctx => {
    await ctx.answerCbQuery();
    if (!can(ctx)) return;
    setState(ctx.from.id, 'admin_paych_add_id');
    await ctx.reply(
      'Send the channel\'s numeric chat ID (e.g. -1001234567890), or forward any post from the channel here.\n\n' +
      '⚠️ Use a NEW channel made only for payments, not one that you sell. The bot must be an admin there with the permission to invite users via link. I will check this for you.'
    );
  });

  bot.action(/^admin_paych_(pch_\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!can(ctx)) return;
    const c = payDb.getChannel(ctx.match[1]);
    if (!c) return ctx.reply('Payment channel not found.');
    const totals = payDb.channelTotals(c.id);
    await ctx.reply(
      `💳 <b>${escapeHtml(c.title)}</b>\n` +
      `Chat ID: ${c.chatId}\n` +
      `Status: ${c.active ? 'Active 🟢' : 'Inactive 🔴'}\n` +
      `Running subscriptions: ${payDb.listActiveSubsOfChannel(c.id).length}\n` +
      `Credited to wallets: ${fmtNum(totals.stars)}⭐ (${totals.credits} payments)`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [btnPrimary('🔍 Check bot permissions', `admin_paych_check_${c.id}`)],
          [c.active ? btnDanger('⏸ Deactivate', `admin_paych_toggle_${c.id}`) : btnSuccess('▶️ Activate', `admin_paych_toggle_${c.id}`)],
          [btnDanger('🗑 Remove', `admin_paych_del_${c.id}`)],
          [Markup.button.callback('⬅️ Back', 'admin_paych')]
        ])
      }
    );
  });

  bot.action(/^admin_paych_check_(pch_\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!can(ctx)) return;
    const c = payDb.getChannel(ctx.match[1]);
    if (!c) return ctx.reply('Payment channel not found.');
    const check = await channelPayments.checkPayChannelBot(ctx.telegram, c.chatId);
    await ctx.reply(describeCheck({ ...check, title: c.title }), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', `admin_paych_${c.id}`)]])
    });
  });

  bot.action(/^admin_paych_toggle_(pch_\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!can(ctx)) return;
    const c = payDb.getChannel(ctx.match[1]);
    if (!c) return;
    payDb.updateChannel(c.id, { active: !c.active });
    auditDb.add(ctx.from.id, 'channel', `payment channel ${c.title} ${!c.active ? 'activated' : 'deactivated'}`);
    await ctx.reply(`Payment channel is now ${!c.active ? 'Active 🟢 (used for new top-ups)' : 'Inactive 🔴 (no new top-ups; running subscriptions are still credited)'}.`);
  });

  bot.action(/^admin_paych_del_(pch_\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!can(ctx)) return;
    const c = payDb.getChannel(ctx.match[1]);
    if (!c) return ctx.reply('Payment channel not found.');
    const running = payDb.listActiveSubsOfChannel(c.id).length;
    await ctx.reply(
      `🗑 Remove <b>${escapeHtml(c.title)}</b>?\n\n` +
      (running
        ? `⚠️ ${running} user(s) still have a running subscription here. Telegram keeps charging them, but their wallets will NOT be credited any more once the channel is removed.\n\n`
        : '') +
      'Unused payment links are revoked. Past credits stay in the wallets and statistics. This cannot be undone.',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[btnDanger('Yes, remove', `admin_paych_delyes_${c.id}`), btnPrimary('Cancel', `admin_paych_${c.id}`)]])
      }
    );
  });

  bot.action(/^admin_paych_delyes_(pch_\S+)$/, async ctx => {
    await ctx.answerCbQuery();
    if (!can(ctx)) return;
    const c = payDb.getChannel(ctx.match[1]);
    if (!c) return ctx.reply('Payment channel already removed.');
    for (const link of payDb.listPendingLinksOfChannel(c.id)) {
      try { await ctx.telegram.revokeChatInviteLink(link.chatId, link.inviteLink); } catch (e) { /* already gone */ }
      payDb.updateLink(link.id, { status: 'revoked', revokedAt: new Date().toISOString() });
    }
    for (const sub of payDb.listActiveSubsOfChannel(c.id)) {
      payDb.updateSub(sub.id, { status: 'ended', endedAt: new Date().toISOString(), endedReason: 'channel_removed' });
    }
    payDb.removeChannel(c.id);
    auditDb.add(ctx.from.id, 'channel', `removed payment channel ${c.title} (${c.chatId})`);
    await ctx.reply('Payment channel removed.');
  });

  // The chat ID can arrive as typed text or as a forwarded channel post.
  bot.on('message', async (ctx, next) => {
    const state = getState(ctx.from.id);
    if (!state || (state.step !== 'admin_paych_add_id' && state.step !== 'admin_paych_add_title')) return next();
    if (!can(ctx)) return next();

    if (state.step === 'admin_paych_add_id') {
      const chatId = chatIdFromMessage(ctx.message);
      if (!chatId) return ctx.reply('I need a channel chat ID (numbers, starts with -100) or a post forwarded from the channel.');
      if (payDb.getChannelByChatId(chatId)) {
        clearState(ctx.from.id);
        return ctx.reply('This payment channel is already added.');
      }
      if (channelPayments.isSellingChannel(chatId)) {
        return ctx.reply('This channel is already used as a channel you sell. Use a separate channel for payments.');
      }
      const check = await channelPayments.checkPayChannelBot(ctx.telegram, chatId);
      if (!check.ok) return ctx.reply(describeCheck(check), { parse_mode: 'HTML' });
      setState(ctx.from.id, 'admin_paych_add_title', { chatId, suggestedTitle: check.title });
      return ctx.reply(
        `${describeCheck(check)}\n\nSend a display title for this channel` +
        (check.title ? ` (or send . to use "${escapeHtml(check.title)}"):` : ':'),
        { parse_mode: 'HTML' }
      );
    }

    // admin_paych_add_title
    if (!ctx.message.text) return ctx.reply('Please send the title as text.');
    let title = ctx.message.text.trim();
    if (title === '.' && state.data.suggestedTitle) title = state.data.suggestedTitle;
    title = title.replace(/[<>&]/g, '').slice(0, 64);
    if (!title) return ctx.reply('Please send a non-empty title.');
    clearState(ctx.from.id);
    if (payDb.getChannelByChatId(state.data.chatId)) return ctx.reply('This payment channel is already added.');
    const channel = payDb.addChannel({
      id: genId('pch'), chatId: String(state.data.chatId), title, active: true,
      createdAt: new Date().toISOString(), createdBy: String(ctx.from.id)
    });
    auditDb.add(ctx.from.id, 'channel', `added payment channel ${channel.title} (${channel.chatId})`);
    return ctx.reply(
      `✅ Payment channel added: <b>${escapeHtml(channel.title)}</b>.\n\nUsers can now top up their wallet through it. ` +
      'Test it first with a small amount (e.g. 1⭐) from an account that is not an admin of the channel.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('💳 Payment Channels', 'admin_paych')]]) }
    );
  });
}

module.exports = { register };
