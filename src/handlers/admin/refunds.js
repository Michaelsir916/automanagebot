const { Markup } = require('telegraf');
const adminsDb = require('../../db/admins');
const auditDb = require('../../db/audit');
const paymentsDb = require('../../db/payments');
const subscriptionsDb = require('../../db/subscriptions');
const removedMembersDb = require('../../db/removedMembers');
const channelsDb = require('../../db/channels');
const access = require('../../services/access');
const { btnDanger, btnPrimary } = require('../../utils/keyboards');
const { escapeHtml, fmtDate } = require('../../utils/format');

const USER_RE = /^\d{1,15}$/;

function register(bot) {
  // /charges <userId> - find charge IDs for a user (read-only).
  bot.command('charges', async ctx => {
    if (!adminsDb.hasPermission(ctx.from.id, 'view_payments')) return;
    const userId = (ctx.message.text.split(/\s+/)[1] || '').trim();
    if (!USER_RE.test(userId)) return ctx.reply('Usage: /charges <userId>');
    const list = paymentsDb.listByUser(userId).slice(-10).reverse();
    if (list.length === 0) return ctx.reply('No payments for that user.');
    const lines = list.map(p =>
      `${fmtDate(p.date)} · ${p.stars}⭐ · <b>${paymentsDb.statusOf(p)}</b>\n<code>${escapeHtml(p.telegramPaymentChargeId)}</code>`
    );
    await ctx.reply(`💳 <b>Last payments of ${userId}</b>\n\n${lines.join('\n\n')}`, { parse_mode: 'HTML' });
  });

  bot.action('refund_cancel', async ctx => {
    await ctx.answerCbQuery();
    await ctx.reply('Cancelled.');
  });

  // /revoke <userId> - end all active access right now (queued, retried, audited).
  bot.command('revoke', async ctx => {
    if (!adminsDb.hasPermission(ctx.from.id, 'ban')) return;
    const userId = (ctx.message.text.split(/\s+/)[1] || '').trim();
    if (!USER_RE.test(userId)) return ctx.reply('Usage: /revoke <userId>');
    if (adminsDb.isAdmin(userId)) return ctx.reply('❌ You cannot revoke an admin.');
    const active = subscriptionsDb.listByUser(userId).filter(s => s.status === 'active');
    if (active.length === 0) return ctx.reply('That user has no active subscriptions.');
    const titles = active.map(s => (channelsDb.getById(s.channelId) || { title: s.chatId }).title);
    await ctx.reply(
      `⛔ Revoke access of <code>${userId}</code> to:\n${titles.map(x => `• ${escapeHtml(x)}`).join('\n')}\n\nThey are removed from the channels and cannot rejoin until they pay again.`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[btnDanger('Yes, revoke', `revoke_do_${userId}`), btnPrimary('Cancel', 'refund_cancel')]])
      }
    );
  });

  bot.action(/^revoke_do_(\d{1,15})$/, async ctx => {
    await ctx.answerCbQuery();
    if (!adminsDb.hasPermission(ctx.from.id, 'ban')) return;
    const userId = ctx.match[1];
    const groups = new Set(subscriptionsDb.listByUser(userId).filter(s => s.status === 'active').map(s => s.groupId));
    let n = 0;
    for (const groupId of groups) {
      for (const s of subscriptionsDb.revokeGroup(groupId)) {
        access.enqueueRemoval({ channelId: s.channelId, chatId: s.chatId, userId, reason: 'admin_revoke', subId: s.id });
        access.revokePendingLinks(s.channelId, userId);
        removedMembersDb.add(s.channelId, userId, 'admin_revoke');
        n += 1;
      }
    }
    auditDb.add(ctx.from.id, 'revoke', `user ${userId}, ${n} channel(s)`);
    await ctx.reply(`✅ Access revoked in ${n} channel(s). Removal is queued and retried automatically.`);
  });
}

module.exports = { register };
