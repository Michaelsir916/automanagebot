const { q, tx } = require('./sqlite');
const { genId } = require('../utils/ids');

function loadTxns(userId) {
  return q('SELECT data FROM wallet_txns WHERE user_id = ? ORDER BY seq').all(userId).map(r => JSON.parse(r.data));
}

// `transactions` is loaded only when a caller actually reads it.
function view(userId, balance) {
  let txns = null;
  return { balance, get transactions() { return txns || (txns = loadTxns(userId)); } };
}

function insertTxn(userId, t) {
  q('INSERT INTO wallet_txns(id, user_id, type, charge_id, data) VALUES (?, ?, ?, ?, ?)')
    .run(t.id || null, userId, t.type || null, t.telegramPaymentChargeId || t.channelPayKey || null, JSON.stringify(t));
}

function getBalance(userId) {
  const row = q('SELECT balance FROM wallets WHERE user_id = ?').get(String(userId));
  return row ? row.balance : 0;
}

function getWallet(userId) {
  return view(String(userId), getBalance(userId));
}

// amount can be positive (credit) or negative (debit). Returns the updated
// wallet; its `transactions` list ends with the transaction just written.
function addTransaction(userId, amount, type, meta = {}) {
  const key = String(userId);
  return tx(() => {
    const balance = Math.round((getBalance(key) + amount) * 100) / 100;
    q('INSERT INTO wallets(user_id, balance) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET balance = excluded.balance')
      .run(key, balance);
    insertTxn(key, { id: genId('txn'), type, amount, balanceAfter: balance, date: new Date().toISOString(), ...meta });
    return view(key, balance);
  });
}

function canAfford(userId, price) {
  return getBalance(userId) >= price;
}

// Atomic check-and-debit: returns the updated wallet, or null if the balance is too low.
function tryDebit(userId, amount, type, meta = {}) {
  return tx(() => (getBalance(userId) < amount ? null : addTransaction(userId, -amount, type, meta)));
}

function hasChargeId(userId, chargeId) {
  if (!chargeId) return false;
  return !!q('SELECT 1 FROM wallet_txns WHERE user_id = ? AND charge_id = ? LIMIT 1').get(String(userId), chargeId);
}

function findByChargeId(userId, chargeId) {
  if (!chargeId) return null;
  const row = q('SELECT data FROM wallet_txns WHERE user_id = ? AND charge_id = ? ORDER BY seq LIMIT 1').get(String(userId), chargeId);
  return row ? JSON.parse(row.data) : null;
}

// First transaction of this user's wallet matching the predicate (or null).
function findTxn(userId, predicate) {
  return loadTxns(String(userId)).find(predicate) || null;
}

// True when some transaction carries meta[key] === value (makes refunds and
// credits idempotent across crashes and retries).
function hasMeta(userId, key, value) {
  return !!findTxn(userId, t => t[key] === value);
}

// Every wallet with all transactions. Only for admin statistics.
function listAll() {
  const byUser = new Map();
  for (const r of q('SELECT user_id, data FROM wallet_txns ORDER BY seq').all()) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push(JSON.parse(r.data));
  }
  return q('SELECT user_id, balance FROM wallets').all()
    .map(w => ({ userId: w.user_id, balance: w.balance, transactions: byUser.get(w.user_id) || [] }));
}

// Every transaction dated at or after `since` (ISO), or all of them when null. For statistics.
function listTxnsSince(since) {
  const rows = since
    ? q("SELECT data FROM wallet_txns WHERE json_extract(data, '$.date') >= ? ORDER BY seq").all(since)
    : q('SELECT data FROM wallet_txns ORDER BY seq').all();
  return rows.map(r => JSON.parse(r.data));
}

// Raw insert used by legacy import / backup restore.
function restore(userId, wallet) {
  q('INSERT OR REPLACE INTO wallets(user_id, balance) VALUES (?, ?)').run(String(userId), Number(wallet.balance) || 0);
  for (const t of wallet.transactions || []) insertTxn(String(userId), t);
}

function importLegacy(data) {
  q('DELETE FROM wallet_txns').run();
  q('DELETE FROM wallets').run();
  for (const [id, w] of Object.entries(data.wallets || {})) restore(id, w);
}

function exportLegacy() {
  const out = {};
  for (const w of listAll()) out[w.userId] = { balance: w.balance, transactions: w.transactions };
  return { wallets: out };
}

module.exports = {
  importLegacy, exportLegacy,
  getWallet, getBalance, addTransaction, canAfford, listAll, tryDebit,
  listTxnsSince, hasChargeId, findTxn, findByChargeId, hasMeta
};
