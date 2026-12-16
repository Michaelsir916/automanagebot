const { q } = require('./sqlite');
const { genId } = require('../utils/ids');

// Payment lifecycle (one record per Telegram charge, never deleted):
//   received  - Telegram confirmed the charge, wallet credit not finished yet
//   credited  - wallet credited, everything done
//   rejected  - charge arrived but failed validation; NOT credited, needs an admin
//   refunding - a Stars refund was started and not confirmed yet
//   refunded  - Telegram confirmed the Stars refund
// Records written by older versions have no status and count as "credited".
const STATUSES = ['received', 'credited', 'rejected', 'refunding', 'refunded'];

function statusOf(p) {
  return p.status || 'credited';
}

// Raw insert, ignored when the charge ID already exists. Also used by legacy import.
function insertRaw(rec) {
  return q('INSERT OR IGNORE INTO payments(charge_id, user_id, status, data) VALUES (?, ?, ?, ?)')
    .run(rec.telegramPaymentChargeId || null, rec.userId == null ? null : String(rec.userId), statusOf(rec), JSON.stringify(rec));
}

const parse = row => (row ? JSON.parse(row.data) : null);
const parseAll = rows => rows.map(parse);

function add(userId, stars, chargeId, meta = {}) {
  const payment = {
    id: genId('pay'),
    userId,
    stars,
    telegramPaymentChargeId: chargeId,
    date: new Date().toISOString(),
    status: 'credited',
    ...meta
  };
  insertRaw(payment);
  return payment;
}

// Idempotent insert keyed by the Telegram charge ID. Returns the existing
// record (created: false) when this charge was already seen, so a re-delivered
// update can never create a second payment.
function begin({ chargeId, providerChargeId = '', userId, stars, currency = 'XTR', payload = '', status = 'received', note = '' }) {
  if (!chargeId) throw new Error('chargeId is required');
  const existing = getByCharge(chargeId);
  if (existing) return { record: existing, created: false };
  const record = {
    id: genId('pay'),
    userId: String(userId),
    stars,
    currency,
    telegramPaymentChargeId: chargeId,
    providerPaymentChargeId: providerChargeId || '',
    payload,
    date: new Date().toISOString(),
    status,
    note
  };
  insertRaw(record);
  return { record, created: true };
}

function setStatus(chargeId, status, patch = {}) {
  if (!STATUSES.includes(status)) throw new Error(`Unknown payment status: ${status}`);
  const p = getByCharge(chargeId);
  if (!p) return null;
  p.status = status;
  p.statusAt = new Date().toISOString();
  Object.assign(p, patch);
  q('UPDATE payments SET status = ?, data = ? WHERE charge_id = ?').run(status, JSON.stringify(p), chargeId);
  return p;
}

function getByCharge(chargeId) {
  if (!chargeId) return null;
  return parse(q('SELECT data FROM payments WHERE charge_id = ?').get(chargeId));
}

function listByStatus(status) {
  return parseAll(q('SELECT data FROM payments WHERE status = ? ORDER BY seq').all(status));
}

function listByUser(userId) {
  return parseAll(q('SELECT data FROM payments WHERE user_id = ? ORDER BY seq').all(String(userId)));
}

function listAll() {
  return parseAll(q('SELECT data FROM payments ORDER BY seq').all());
}

// Payments dated at or after `since` (ISO), or all of them when null. For statistics.
function listSince(since) {
  return parseAll(since
    ? q("SELECT data FROM payments WHERE json_extract(data, '$.date') >= ? ORDER BY seq").all(since)
    : q('SELECT data FROM payments ORDER BY seq').all());
}

function hasCharge(chargeId) {
  return !!getByCharge(chargeId);
}

function importLegacy(data) {
  q('DELETE FROM payments').run();
  for (const p of data.payments || []) insertRaw(p);
}

function exportLegacy() {
  return { payments: listAll() };
}

module.exports = { importLegacy, exportLegacy, add, begin, setStatus, getByCharge, listByStatus, listByUser, listAll, listSince, hasCharge, statusOf, STATUSES };
