const { q, tx } = require('./sqlite');

// Payment channels: Telegram channels whose Stars-subscription invite links are
// used to top up wallets. The Stars land in the channel's own balance; the bot
// only keeps the bookkeeping that credits the user's wallet.
//
//   pay_channels  channel: { id, chatId, title, active, createdAt, createdBy }
//   pay_links     one subscription invite link made for a user and an amount
//                 link: { id, channelId, chatId, userId, inviteLink, stars,
//                         status: 'pending' | 'used' | 'revoked', createdAt }
//   pay_subs      one user's running monthly subscription in a channel
//                 sub: { id, userId, channelId, chatId, linkId, stars,
//                        status: 'active' | 'ended', cycles, startedAt, nextCheckAt }
//   pay_credits   ledger, one row per credited month; the key is unique, so a
//                 repeated update can never credit the same month twice
//                 credit: { key, userId, subId, channelId, stars, cycle,
//                           status: 'received' | 'credited' }

const parse = row => (row ? JSON.parse(row.data) : null);
const parseAll = rows => rows.map(parse);
const text = v => (v === undefined || v === null ? null : String(v));

// ---------- channels ----------
function putChannel(c) {
  q(`INSERT INTO pay_channels(id, chat_id, active, data) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET chat_id = excluded.chat_id, active = excluded.active, data = excluded.data`)
    .run(String(c.id), String(c.chatId), c.active ? 1 : 0, JSON.stringify(c));
}
function listChannels() { return parseAll(q('SELECT data FROM pay_channels ORDER BY rowid').all()); }
function listActiveChannels() { return parseAll(q('SELECT data FROM pay_channels WHERE active = 1 ORDER BY rowid').all()); }
function getChannel(id) { return parse(q('SELECT data FROM pay_channels WHERE id = ?').get(String(id))); }
function getChannelByChatId(chatId) { return parse(q('SELECT data FROM pay_channels WHERE chat_id = ?').get(String(chatId))); }
function addChannel(c) { putChannel(c); return c; }
function updateChannel(id, patch) {
  const c = getChannel(id);
  if (!c) return null;
  const next = { ...c, ...patch };
  putChannel(next);
  return next;
}
function removeChannel(id) { q('DELETE FROM pay_channels WHERE id = ?').run(String(id)); }

// ---------- links ----------
function putLink(l) {
  q(`INSERT INTO pay_links(id, channel_id, user_id, chat_id, invite_link, stars, status, created_at, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data`)
    .run(String(l.id), String(l.channelId), String(l.userId), String(l.chatId), String(l.inviteLink),
      Number(l.stars), String(l.status), String(l.createdAt), JSON.stringify(l));
}
function addLink(l) { putLink(l); return l; }
function getLink(id) { return parse(q('SELECT data FROM pay_links WHERE id = ?').get(String(id))); }
function updateLink(id, patch) {
  const l = getLink(id);
  if (!l) return null;
  const next = { ...l, ...patch };
  putLink(next);
  return next;
}
// The link Telegram reports for a join, whether it was already used or not.
function findLinkByInvite(chatId, inviteLink) {
  return parse(q("SELECT data FROM pay_links WHERE chat_id = ? AND invite_link = ? AND status != 'revoked' ORDER BY rowid LIMIT 1")
    .get(String(chatId), String(inviteLink)));
}
// A still-unused link this user already got for the same channel and amount.
function findReusableLink(userId, channelId, stars, createdAfterIso) {
  return parse(q(`SELECT data FROM pay_links WHERE user_id = ? AND channel_id = ? AND stars = ? AND status = 'pending'
                  AND created_at >= ? ORDER BY rowid DESC LIMIT 1`)
    .get(String(userId), String(channelId), Number(stars), createdAfterIso));
}
function listPendingLinksOlderThan(iso) {
  return parseAll(q("SELECT data FROM pay_links WHERE status = 'pending' AND created_at < ? ORDER BY rowid").all(iso));
}
function listPendingLinksOfChannel(channelId) {
  return parseAll(q("SELECT data FROM pay_links WHERE status = 'pending' AND channel_id = ? ORDER BY rowid").all(String(channelId)));
}

// ---------- subscriptions ----------
function putSub(s) {
  q(`INSERT INTO pay_subs(id, user_id, channel_id, chat_id, status, stars, next_check_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, stars = excluded.stars, next_check_at = excluded.next_check_at, data = excluded.data`)
    .run(String(s.id), String(s.userId), String(s.channelId), String(s.chatId), String(s.status), Number(s.stars),
      text(s.nextCheckAt), JSON.stringify(s));
}
function getSub(id) { return parse(q('SELECT data FROM pay_subs WHERE id = ?').get(String(id))); }
function updateSub(id, patch) {
  const s = getSub(id);
  if (!s) return null;
  const next = { ...s, ...patch };
  putSub(next);
  return next;
}
function findActiveSub(userId, chatId) {
  return parse(q("SELECT data FROM pay_subs WHERE user_id = ? AND chat_id = ? AND status = 'active' ORDER BY rowid DESC LIMIT 1")
    .get(String(userId), String(chatId)));
}
function listActiveSubsOfUser(userId) {
  return parseAll(q("SELECT data FROM pay_subs WHERE user_id = ? AND status = 'active' ORDER BY rowid").all(String(userId)));
}
function listDueSubs(nowIso) {
  return parseAll(q("SELECT data FROM pay_subs WHERE status = 'active' AND next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at").all(nowIso));
}
function listActiveSubsOfChannel(channelId) {
  return parseAll(q("SELECT data FROM pay_subs WHERE status = 'active' AND channel_id = ? ORDER BY rowid").all(String(channelId)));
}

// ---------- credit ledger ----------
function getCredit(key) { return parse(q('SELECT data FROM pay_credits WHERE key = ?').get(String(key))); }
function putCredit(c) {
  q(`INSERT INTO pay_credits(key, user_id, status, created_at, data) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET status = excluded.status, data = excluded.data`)
    .run(String(c.key), String(c.userId), String(c.status), String(c.createdAt), JSON.stringify(c));
}
// Inserts the ledger row if it is new. Returns { credit, created }.
function beginCredit(credit) {
  return tx(() => {
    const existing = getCredit(credit.key);
    if (existing) return { credit: existing, created: false };
    const row = { ...credit, status: 'received', createdAt: new Date().toISOString() };
    putCredit(row);
    return { credit: row, created: true };
  });
}
function markCredited(key) {
  const c = getCredit(key);
  if (!c) return null;
  const next = { ...c, status: 'credited', creditedAt: new Date().toISOString() };
  putCredit(next);
  return next;
}
function listCreditsByStatus(status, olderThanIso) {
  return parseAll(q('SELECT data FROM pay_credits WHERE status = ? AND created_at <= ? ORDER BY created_at').all(String(status), olderThanIso));
}

// A new subscription and its first ledger row are written together, so a crash
// can never leave a paid subscription without its credit row.
function createSubWithCredit(sub, credit) {
  return tx(() => {
    putSub(sub);
    return beginCredit(credit);
  });
}

function channelTotals(channelId) {
  const row = q(`SELECT COUNT(*) AS n, COALESCE(SUM(json_extract(data, '$.stars')), 0) AS stars FROM pay_credits
                 WHERE status = 'credited' AND json_extract(data, '$.channelId') = ?`).get(String(channelId));
  return { credits: row.n, stars: row.stars };
}

// ---------- backup / restore ----------
function importLegacy(data) {
  for (const table of ['pay_channels', 'pay_links', 'pay_subs', 'pay_credits']) q(`DELETE FROM ${table}`).run();
  for (const c of data.channels || []) putChannel(c);
  for (const l of data.links || []) putLink(l);
  for (const s of data.subs || []) putSub(s);
  for (const c of data.credits || []) putCredit(c);
}
function exportLegacy() {
  return {
    channels: listChannels(),
    links: parseAll(q('SELECT data FROM pay_links ORDER BY rowid').all()),
    subs: parseAll(q('SELECT data FROM pay_subs ORDER BY rowid').all()),
    credits: parseAll(q('SELECT data FROM pay_credits ORDER BY created_at').all())
  };
}

module.exports = {
  listChannels, listActiveChannels, getChannel, getChannelByChatId, addChannel, updateChannel, removeChannel,
  addLink, getLink, updateLink, findLinkByInvite, findReusableLink, listPendingLinksOlderThan, listPendingLinksOfChannel,
  getSub, updateSub, findActiveSub, listActiveSubsOfUser, listDueSubs, listActiveSubsOfChannel,
  getCredit, beginCredit, markCredited, listCreditsByStatus, createSubWithCredit, channelTotals,
  importLegacy, exportLegacy
};
