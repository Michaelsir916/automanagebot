const { q } = require('./sqlite');

const parse = row => (row ? JSON.parse(row.data) : null);
const parseAll = rows => rows.map(parse);

function put(t) {
  q(`INSERT INTO tickets(no, user_id, status, data) VALUES (?, ?, ?, ?)
     ON CONFLICT(no) DO UPDATE SET user_id = excluded.user_id, status = excluded.status, data = excluded.data`)
    .run(t.no, String(t.userId), t.status || null, JSON.stringify(t));
}

function get(no) {
  return parse(q('SELECT data FROM tickets WHERE no = ?').get(Number(no)));
}

function getOpenByUser(userId) {
  return parse(q("SELECT data FROM tickets WHERE user_id = ? AND status = 'open' ORDER BY no LIMIT 1").get(String(userId)));
}

function open(userId, text) {
  const now = new Date().toISOString();
  const t = {
    no: q('SELECT COALESCE(MAX(no), 0) + 1 AS next FROM tickets').get().next,
    userId: String(userId), status: 'open', createdAt: now, closedAt: null, closedBy: null,
    messages: [{ from: 'user', text: String(text).slice(0, 2000), at: now }]
  };
  put(t);
  return t;
}

function addMessage(no, from, text) {
  const t = get(no);
  if (!t) return null;
  t.messages.push({ from, text: String(text).slice(0, 2000), at: new Date().toISOString() });
  put(t);
  return t;
}

function close(no, adminId) {
  const t = get(no);
  if (!t || t.status === 'closed') return null;
  t.status = 'closed';
  t.closedAt = new Date().toISOString();
  t.closedBy = String(adminId);
  put(t);
  return t;
}

function listOpen() {
  return parseAll(q("SELECT data FROM tickets WHERE status = 'open' ORDER BY no").all());
}

function importLegacy(data) {
  q('DELETE FROM tickets').run();
  for (const t of Object.values(data.tickets || {})) put(t);
}

function exportLegacy() {
  const tickets = {};
  let seq = 0;
  q('SELECT no, data FROM tickets ORDER BY no').all().forEach(r => { tickets[String(r.no)] = JSON.parse(r.data); seq = r.no; });
  return { seq, tickets };
}

module.exports = { getOpenByUser, open, addMessage, close, get, listOpen, importLegacy, exportLegacy };
