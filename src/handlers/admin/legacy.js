// Bridge between the old JSON files and SQLite. The same functions power the
// one-time migration on first start, backups (export) and restores (import),
// so old backups keep working.
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./dataDir');
const { conn, q, tx } = require('./sqlite');

// File name -> the module that stores that data in SQLite.
const SOURCES = {
  'users.json': require('./users'),
  'wallets.json': require('./wallets'),
  'payments.json': require('./payments'),
  'subscriptions.json': require('./subscriptions'),
  'links.json': require('./links'),
  'removedMembers.json': require('./removedMembers'),
  'refunds.json': require('./refunds'),
  'manualPayments.json': require('./manualPayments'),
  'tickets.json': require('./tickets'),
  'jobs.json': require('./jobs'),
  'membership_events.json': require('./membershipEvents'),
  'coupons.json': require('./coupons'),
  'channelpay.json': require('./channelPay')
};
const NAMES = Object.keys(SOURCES);

// files: { 'wallets.json': <JSON string or object>, ... }. Replaces the matching
// tables in one transaction; nothing changes if any file is invalid.
function importFiles(files) {
  const data = {};
  for (const name of NAMES) {
    if (files[name] === undefined) continue;
    data[name] = typeof files[name] === 'string' ? JSON.parse(files[name]) : files[name];
  }
  tx(() => {
    for (const [name, parsed] of Object.entries(data)) SOURCES[name].importLegacy(parsed);
  });
}

function exportFiles() {
  const out = {};
  for (const name of NAMES) out[name] = JSON.stringify(SOURCES[name].exportLegacy());
  return out;
}

// Runs once, on the first start with a fresh database: imports the old JSON
// files and renames them to *.migrated (kept as a safety copy, never read again).
function migrateFiles() {
  if (q('PRAGMA user_version').get().user_version !== 0) return;
  const found = {};
  for (const name of NAMES) {
    const file = path.join(DATA_DIR, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim()) found[name] = text;
  }
  if (Object.keys(found).length) {
    importFiles(found);
    for (const name of Object.keys(found)) {
      fs.renameSync(path.join(DATA_DIR, name), path.join(DATA_DIR, `${name}.migrated`));
    }
    console.log(`[db] migrated ${Object.keys(found).join(', ')} to SQLite`);
  }
  conn().exec('PRAGMA user_version = 1');
}

module.exports = { NAMES, importFiles, exportFiles, migrateFiles };
