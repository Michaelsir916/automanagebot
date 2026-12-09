const { q } = require('./sqlite');
const { genId } = require('../utils/ids');

// status: 'awaiting_proof' | 'pending' | 'approved' | 'rejected' | 'cancelled'
const parse = row => (row ? JSON.parse(row.data) : null);
const parseAll = rows => rows.map(parse);

function put(item) {
  q(`INSERT INTO manual_payments(id, user_id, status, file_unique_id, data) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, status = excluded.status,
       file_unique_id = excluded.file_unique_id, data = excluded.data`)
    .run(item.id, String(item.userId), item.status || null, item.fileUniqueId || null, JSON.stringify(item));
}

function create(userId, rupees, stars) {
  const item = {
    id: genId('upi'), userId: String(userId), rupees, stars,
    status: 'awaiting_proof', fileUniqueId: null, fileId: null,
    createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null
  };
  put(item);
  return item;
}

function get(id) {
  return parse(q('SELECT data FROM manual_payments WHERE id = ?').get(id));
}

function update(id, patch) {
  const item = get(id);
  if (!item) return null;
  const next = { ...item, ...patch };
  put(next);
  return next;
}

function getAwaitingProof(userId) {
  return parse(q("SELECT data FROM manual_payments WHERE user_id = ? AND status = 'awaiting_proof' ORDER BY rowid LIMIT 1").get(String(userId)));
}

function proofAlreadyUsed(fileUniqueId) {
  if (!fileUniqueId) return false;
  return !!q("SELECT 1 FROM manual_payments WHERE file_unique_id = ? AND status IN ('pending', 'approved') LIMIT 1").get(fileUniqueId);
}

function listPending() {
  return parseAll(q("SELECT data FROM manual_payments WHERE status = 'pending' ORDER BY rowid").all());
}

function importLegacy(data) {
  q('DELETE FROM manual_payments').run();
  for (const [id, item] of Object.entries(data.items || {})) put({ ...item, id: item.id || id });
}

function exportLegacy() {
  const items = {};
  q('SELECT id, data FROM manual_payments ORDER BY rowid').all().forEach(r => { items[r.id] = JSON.parse(r.data); });
  return { items };
}

module.exports = { create, get, update, getAwaitingProof, proofAlreadyUsed, listPending, importLegacy, exportLegacy };
