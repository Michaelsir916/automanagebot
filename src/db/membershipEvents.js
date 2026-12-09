const { q, tx } = require('./sqlite');
const { genId } = require('../utils/ids');

const MAX_EVENTS = 20000;

// Append-only (capped) log of membership changes the bot actually OBSERVED
// through chat_member updates or performed itself. It starts empty on the day
// tracking is first used: Telegram's Bot API cannot list existing members or
// replay history, so nothing before `trackingSince` is known.

// Map a Telegram chat_member status change onto a small, stable vocabulary.
function classify(oldStatus, newStatus, actorId, userId) {
  const wasIn = ['member', 'administrator', 'creator'].includes(oldStatus) || oldStatus === 'restricted';
  if (newStatus === 'member' && oldStatus !== 'member') return 'joined';
  if (newStatus === 'left') return 'left';
  if (newStatus === 'kicked') return String(actorId) === String(userId) ? 'banned' : 'removed';
  if (newStatus === 'restricted') return 'restricted';
  if (newStatus === 'administrator' || newStatus === 'creator') return wasIn ? 'promoted' : 'joined';
  return 'other';
}

function insert(event) {
  q('INSERT INTO membership_events(chat_id, user_id, at, kind, update_id, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(event.chatId, event.userId, event.at, event.kind || null, event.updateId ?? null, JSON.stringify(event));
}

// Returns the stored event, or null when this Telegram update was already recorded.
function record(ev) {
  return tx(() => {
    if (ev.updateId !== undefined && ev.updateId !== null) {
      const dup = q('SELECT 1 FROM membership_events WHERE update_id = ? AND user_id = ? AND chat_id = ? LIMIT 1')
        .get(ev.updateId, String(ev.userId), String(ev.chatId));
      if (dup) return null;
    }
    const at = ev.at || new Date().toISOString();
    q("INSERT OR IGNORE INTO meta(key, value) VALUES ('tracking_since', ?)").run(at);
    const event = {
      id: genId('mev'), at,
      chatId: String(ev.chatId), channelId: ev.channelId || null, userId: String(ev.userId),
      kind: ev.kind, oldStatus: ev.oldStatus || null, newStatus: ev.newStatus || null,
      source: ev.source || 'telegram', actorId: ev.actorId ? String(ev.actorId) : null,
      inviteLink: ev.inviteLink ? 'yes' : null, // the link itself is a secret; only note that one was used
      updateId: ev.updateId ?? null, reason: ev.reason || null
    };
    insert(event);
    q('DELETE FROM membership_events WHERE seq <= (SELECT MAX(seq) FROM membership_events) - ?').run(MAX_EVENTS);
    return event;
  });
}

function trackingSince() {
  const row = q("SELECT value FROM meta WHERE key = 'tracking_since'").get();
  return row ? row.value : null;
}

function list({ chatId = null, userId = null, limit = 20, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (chatId) { where.push('chat_id = ?'); params.push(String(chatId)); }
  if (userId) { where.push('user_id = ?'); params.push(String(userId)); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = q(`SELECT COUNT(*) AS n FROM membership_events ${clause}`).get(...params).n;
  const items = q(`SELECT data FROM membership_events ${clause} ORDER BY seq DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset).map(r => JSON.parse(r.data));
  return { total, items };
}

// Counts of observed events per kind for one chat since `since`.
function summarize(chatId, since) {
  const out = { joined: 0, left: 0, removed: 0, banned: 0, restricted: 0 };
  const rows = since
    ? q('SELECT kind, COUNT(*) AS n FROM membership_events WHERE chat_id = ? AND at >= ? GROUP BY kind').all(String(chatId), since.toISOString())
    : q('SELECT kind, COUNT(*) AS n FROM membership_events WHERE chat_id = ? GROUP BY kind').all(String(chatId));
  for (const r of rows) if (out[r.kind] !== undefined) out[r.kind] = r.n;
  return out;
}

function importLegacy(data) {
  q('DELETE FROM membership_events').run();
  q("DELETE FROM meta WHERE key = 'tracking_since'").run();
  if (data.trackingSince) q("INSERT INTO meta(key, value) VALUES ('tracking_since', ?)").run(data.trackingSince);
  for (const e of data.events || []) insert(e);
}

function exportLegacy() {
  return {
    trackingSince: trackingSince(),
    events: q('SELECT data FROM membership_events ORDER BY seq').all().map(r => JSON.parse(r.data))
  };
}

module.exports = { record, classify, trackingSince, list, summarize, importLegacy, exportLegacy };
