const { q } = require('./sqlite');
const { genId } = require('../utils/ids');

// Append-only refund ledger. Every refund is its own record with a unique
// `key`, so pressing a refund button twice (or retrying after a crash) finds
// the same record instead of paying out twice.
//   kind:   'stars'          - Telegram Stars returned to the payer via refundStarPayment
//           'wallet_credit'  - wallet balance credited back (failed delivery, link misuse)
//   status: 'pending' -> 'completed' | 'failed'

const parse = row => (row ? JSON.parse(row.data) : null);
const parseAll = rows => rows.map(parse);

function insert(record) {
  q('INSERT OR IGNORE INTO refunds(key, status, data) VALUES (?, ?, ?)').run(record.key, record.status || null, JSON.stringify(record));
}

function begin(key, fields) {
  const existing = getByKey(key);
  if (existing) return { record: existing, created: false };
  const now = new Date().toISOString();
  const record = { id: genId('rf'), key, status: 'pending', createdAt: now, updatedAt: now, ...fields };
  insert(record);
  return { record, created: true };
}

function update(key, patch) {
  const r = getByKey(key);
  if (!r) return null;
  Object.assign(r, patch, { updatedAt: new Date().toISOString() });
  q('UPDATE refunds SET status = ?, data = ? WHERE key = ?').run(r.status || null, JSON.stringify(r), key);
  return r;
}

function getByKey(key) {
  return parse(q('SELECT data FROM refunds WHERE key = ?').get(key));
}

function listPending() {
  return parseAll(q("SELECT data FROM refunds WHERE status = 'pending' ORDER BY seq").all());
}

// Completed refunds finished at or after `since` (ISO), or all of them when null. For statistics.
function listCompleted(since) {
  return parseAll(since
    ? q("SELECT data FROM refunds WHERE status = 'completed' AND json_extract(data, '$.completedAt') >= ? ORDER BY seq").all(since)
    : q("SELECT data FROM refunds WHERE status = 'completed' ORDER BY seq").all());
}

function importLegacy(data) {
  q('DELETE FROM refunds').run();
  for (const r of data.refunds || []) insert(r);
}

function exportLegacy() {
  return { refunds: parseAll(q('SELECT data FROM refunds ORDER BY seq').all()) };
}

module.exports = { begin, update, getByKey, listPending, listCompleted, importLegacy, exportLegacy };
