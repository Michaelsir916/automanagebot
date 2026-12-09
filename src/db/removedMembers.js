const { q } = require('./sqlite');

const parseAll = rows => rows.map(r => JSON.parse(r.data));

function key(channelId, userId) {
  return `${channelId}:${userId}`;
}

function put(k, rec) {
  q(`INSERT INTO removed_members(key, user_id, data) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET user_id = excluded.user_id, data = excluded.data`)
    .run(k, String(rec.userId), JSON.stringify(rec));
}

// Someone who was kicked (subscription expiry, misuse, etc.) lands here.
// While they're on this list for a channel, a join request for that
// channel is blocked even if the invite link itself would otherwise match -
// they're only let back in once they're removed from this list, which
// happens automatically the moment they buy fresh access again.
function add(channelId, userId, reason) {
  put(key(channelId, userId), { channelId, userId: String(userId), reason, removedAt: new Date().toISOString() });
}

function remove(channelId, userId) {
  return q('DELETE FROM removed_members WHERE key = ?').run(key(channelId, userId)).changes > 0;
}

function isRemoved(channelId, userId) {
  return !!q('SELECT 1 FROM removed_members WHERE key = ?').get(key(channelId, userId));
}

function count() {
  return q('SELECT COUNT(*) AS n FROM removed_members').get().n;
}

// One page of the removed list, oldest first.
function page(limit, offset) {
  return parseAll(q('SELECT data FROM removed_members ORDER BY rowid LIMIT ? OFFSET ?').all(limit, offset));
}

function listByUser(userId) {
  return parseAll(q('SELECT data FROM removed_members WHERE user_id = ? ORDER BY rowid').all(String(userId)));
}

function importLegacy(data) {
  q('DELETE FROM removed_members').run();
  for (const [k, rec] of Object.entries(data.removed || {})) put(k, rec);
}

function exportLegacy() {
  const removed = {};
  q('SELECT key, data FROM removed_members ORDER BY rowid').all().forEach(r => { removed[r.key] = JSON.parse(r.data); });
  return { removed };
}

module.exports = { add, remove, isRemoved, count, page, listByUser, importLegacy, exportLegacy };
