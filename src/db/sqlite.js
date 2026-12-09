const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR } = require('./dataDir');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, username_lc TEXT, referral_code TEXT, referred_by TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS users_username ON users(username_lc);
CREATE INDEX IF NOT EXISTS users_refcode ON users(referral_code);
CREATE INDEX IF NOT EXISTS users_referrer ON users(referred_by);
CREATE INDEX IF NOT EXISTS users_joined ON users(json_extract(data, '$.joinedAt'));

CREATE TABLE IF NOT EXISTS wallets (user_id TEXT PRIMARY KEY, balance REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS wallet_txns (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, user_id TEXT NOT NULL,
  type TEXT, charge_id TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS wtx_user ON wallet_txns(user_id, seq);
CREATE INDEX IF NOT EXISTS wtx_charge ON wallet_txns(user_id, charge_id) WHERE charge_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS wtx_type ON wallet_txns(type);
CREATE INDEX IF NOT EXISTS wtx_date ON wallet_txns(json_extract(data, '$.date'));

CREATE TABLE IF NOT EXISTS payments (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, charge_id TEXT UNIQUE, user_id TEXT,
  status TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pay_user ON payments(user_id);
CREATE INDEX IF NOT EXISTS pay_status ON payments(status);
CREATE INDEX IF NOT EXISTS pay_date ON payments(json_extract(data, '$.date'));

CREATE TABLE IF NOT EXISTS subscriptions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, group_id TEXT, user_id TEXT NOT NULL,
  plan_id TEXT, status TEXT, expires_at TEXT, auto_renew INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sub_user_status ON subscriptions(user_id, status, expires_at);
CREATE INDEX IF NOT EXISTS sub_group ON subscriptions(group_id);
CREATE INDEX IF NOT EXISTS sub_status ON subscriptions(status, expires_at);
CREATE TABLE IF NOT EXISTS links (
  id TEXT PRIMARY KEY, status TEXT, chat_id TEXT, invite_link TEXT, owner TEXT, expires_at TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS links_invite ON links(invite_link);
CREATE INDEX IF NOT EXISTS links_owner ON links(owner);
CREATE INDEX IF NOT EXISTS links_status ON links(status, expires_at);

CREATE TABLE IF NOT EXISTS removed_members (key TEXT PRIMARY KEY, user_id TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS removed_user ON removed_members(user_id);

CREATE TABLE IF NOT EXISTS refunds (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, status TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS refunds_status ON refunds(status);

CREATE TABLE IF NOT EXISTS manual_payments (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, status TEXT, file_unique_id TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS manual_user ON manual_payments(user_id, status);
CREATE INDEX IF NOT EXISTS manual_proof ON manual_payments(file_unique_id);

CREATE TABLE IF NOT EXISTS tickets (no INTEGER PRIMARY KEY, user_id TEXT NOT NULL, status TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tickets_user ON tickets(user_id, status);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, status TEXT NOT NULL, run_at TEXT, dedupe_key TEXT, updated_at TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(status, run_at);
CREATE INDEX IF NOT EXISTS jobs_dedupe ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS membership_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, user_id TEXT, at TEXT, kind TEXT, update_id INTEGER, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mev_chat ON membership_events(chat_id, at);
CREATE INDEX IF NOT EXISTS mev_user ON membership_events(user_id);
CREATE INDEX IF NOT EXISTS mev_update ON membership_events(update_id) WHERE update_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS coupons (code TEXT PRIMARY KEY, data TEXT NOT NULL);
`;

let db = null;
let depth = 0;
const cache = new Map();

function conn() {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(path.join(DATA_DIR, 'bot.db'));
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    db.exec(SCHEMA);
    require('./legacy').migrateFiles();
  } catch (err) {
    close();
    throw err;
  }
  return db;
}

// Prepared statements are compiled once and reused.
function q(sql) {
  conn();
  let s = cache.get(sql);
  if (!s) { s = db.prepare(sql); cache.set(sql, s); }
  return s;
}

// Runs fn (synchronous!) in one transaction. Nested calls join the outer one.
function tx(fn) {
  const d = conn();
  if (depth > 0) return fn();
  depth = 1;
  d.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    d.exec('COMMIT');
    return result;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  } finally {
    depth = 0;
  }
}

function close() {
  if (!db) return;
  cache.clear();
  depth = 0;
  try { db.close(); } catch (e) { /* already closed */ }
  db = null;
}

module.exports = { conn, q, tx, close };
