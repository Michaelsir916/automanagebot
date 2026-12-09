const adminsDb = require('../db/admins');

// Per-user flood guard for messages and button taps: at most `max` per
// `windowMs`. Payments and join/membership updates are never limited.
function rateLimit({ max = 20, windowMs = 10 * 1000, maxUsers = 5000 } = {}) {
  const windows = new Map(); // userId -> { start, count }

  return (ctx, next) => {
    const type = ctx.updateType;
    const uid = ctx.from && ctx.from.id;
    if (!uid || (type !== 'message' && type !== 'callback_query')) return next();
    if (ctx.message && ctx.message.successful_payment) return next();

    const now = Date.now();
    let w = windows.get(uid);
    if (!w || now - w.start >= windowMs) {
      if (windows.size >= maxUsers) {
        for (const [id, x] of windows) if (now - x.start >= windowMs) windows.delete(id);
        if (windows.size >= maxUsers) windows.clear();
      }
      w = { start: now, count: 0 };
      windows.set(uid, w);
    }
    w.count += 1;
    if (w.count <= max || adminsDb.isAdmin(uid)) return next();

    if (ctx.callbackQuery) {
      ctx.telegram.answerCbQuery(ctx.callbackQuery.id, '⏳ Too fast, please slow down.').catch(() => {});
    }
  };
}

module.exports = { rateLimit };
