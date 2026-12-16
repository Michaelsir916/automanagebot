const { q } = require('./sqlite');

const WRITE_EVERY_MS = 10 * 60 * 1000;

function refCodeFor(id) {
  return 'R' + Number(id).toString(36).toUpperCase();
}

function put(u) {
  q(`INSERT INTO users(id, username_lc, referral_code, referred_by, data) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET username_lc = excluded.username_lc,
       referral_code = excluded.referral_code, referred_by = excluded.referred_by, data = excluded.data`)
    .run(String(u.id), (u.username || '').toLowerCase(), u.referralCode || null, u.referredBy || null, JSON.stringify(u));
}

const parse = row => (row ? JSON.parse(row.data) : null);

function get(userId) {
  return parse(q('SELECT data FROM users WHERE id = ?').get(String(userId)));
}

// Called on every update: writes only when something changed, and refreshes
// lastSeen at most once per 10 minutes.
function touch(from) {
  if (!from || from.is_bot) return null;
  const now = Date.now();
  let u = get(from.id);

  if (!u) {
    const iso = new Date(now).toISOString();
    u = {
      id: String(from.id),
      username: from.username || '',
      firstName: from.first_name || '',
      lastName: from.last_name || '',
      lang: 'ml',
      joinedAt: iso,
      lastSeen: iso,
      referralCode: refCodeFor(from.id),
      referredBy: null,
      referralRewarded: false,
      blocked: false
    };
    put(u);
    return u;
  }

  let changed = false;
  const un = from.username || '';
  const fn = from.first_name || '';
  if (u.username !== un || u.firstName !== fn) {
    u.username = un; u.firstName = fn; u.lastName = from.last_name || '';
    changed = true;
  }
  if (u.blocked) { u.blocked = false; changed = true; }
  if (!(now - Date.parse(u.lastSeen) <= WRITE_EVERY_MS)) {
    u.lastSeen = new Date(now).toISOString();
    changed = true;
  }
  if (changed) put(u);
  return u;
}

function update(userId, patch) {
  const u = get(userId);
  if (!u) return null;
  const next = { ...u, ...patch };
  put(next);
  return next;
}

function getLang(userId) {
  const u = get(userId);
  return u && u.lang ? u.lang : 'ml';
}

function setLang(userId, lang) {
  return update(userId, { lang });
}

function markBlocked(userId) {
  return update(userId, { blocked: true });
}

function list() {
  return q('SELECT data FROM users ORDER BY rowid').all().map(parse);
}

function count() {
  return q('SELECT COUNT(*) AS n FROM users').get().n;
}

// joinedAt timestamps of users who joined at or after `since` (ISO), or of everyone when null.
function joinedSince(since) {
  const rows = since
    ? q("SELECT json_extract(data, '$.joinedAt') AS at FROM users WHERE json_extract(data, '$.joinedAt') >= ?").all(since)
    : q("SELECT json_extract(data, '$.joinedAt') AS at FROM users").all();
  return rows.map(r => r.at);
}

// [[referrerId, rewardedReferrals], ...] best first.
function topReferrers(limit) {
  return q(`SELECT referred_by AS id, COUNT(*) AS n FROM users
            WHERE referred_by IS NOT NULL AND json_extract(data, '$.referralRewarded') = 1
            GROUP BY referred_by ORDER BY n DESC, MIN(rowid) LIMIT ?`).all(limit).map(r => [r.id, r.n]);
}

function findByUsername(username) {
  return parse(q('SELECT data FROM users WHERE username_lc = ? LIMIT 1').get(String(username).replace(/^@/, '').toLowerCase()));
}

function findByReferralCode(code) {
  return parse(q('SELECT data FROM users WHERE referral_code = ? LIMIT 1').get(String(code).toUpperCase()));
}

// Attach a referrer once, and only if the new user has no referrer yet and
// is not referring themselves.
function setReferrer(userId, referrerId) {
  if (String(userId) === String(referrerId)) return false;
  const u = get(userId);
  if (!u || u.referredBy) return false;
  if (!get(referrerId)) return false;
  update(userId, { referredBy: String(referrerId) });
  return true;
}

function listReferrals(referrerId) {
  return q('SELECT data FROM users WHERE referred_by = ? ORDER BY rowid').all(String(referrerId)).map(parse);
}

function hasUsedTrial(userId, planId) {
  const u = get(userId);
  return !!(u && (u.trials || []).includes(planId));
}

function markTrialUsed(userId, planId) {
  const u = get(userId);
  if (!u) return null;
  return update(userId, { trials: Array.from(new Set([...(u.trials || []), planId])) });
}

function importLegacy(data) {
  q('DELETE FROM users').run();
  for (const [id, u] of Object.entries(data.users || {})) put({ ...u, id: u.id || id });
}

function exportLegacy() {
  const users = {};
  list().forEach(u => { users[u.id] = u; });
  return { users };
}

module.exports = {
  importLegacy, exportLegacy, hasUsedTrial, markTrialUsed,
  touch, get, update, getLang, setLang, markBlocked, list, count, joinedSince, topReferrers,
  findByUsername, findByReferralCode, setReferrer, listReferrals, refCodeFor
};
