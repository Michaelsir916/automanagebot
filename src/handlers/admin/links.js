const { q } = require('./sqlite');

const parse = row => (row ? JSON.parse(row.data) : null);
const parseAll = rows => rows.map(parse);
const text = v => (v === undefined || v === null ? null : String(v));

function put(link) {
  q(`INSERT INTO links(id, status, chat_id, invite_link, owner, expires_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, chat_id = excluded.chat_id,
       invite_link = excluded.invite_link, owner = excluded.owner, expires_at = excluded.expires_at, data = excluded.data`)
    .run(String(link.id), text(link.status), text(link.chatId), text(link.inviteLink), text(link.ownerUserId),
      text(link.expiresAt), JSON.stringify(link));
}

function add(link) {
  put(link);
  return link;
}

function getById(id) {
  return parse(q('SELECT data FROM links WHERE id = ?').get(String(id)));
}

function update(id, patch) {
  const link = getById(id);
  if (!link) return null;
  const next = { ...link, ...patch };
  put(next);
  return next;
}

// Find a link with this status for this chat + exact invite link string
function findByInvite(status, chatId, inviteLinkStr) {
  return parse(q('SELECT data FROM links WHERE invite_link = ? AND status = ? AND chat_id = ? ORDER BY rowid LIMIT 1')
    .get(inviteLinkStr, status, String(chatId)));
}

// Find a still-pending link matching this chat + exact invite link string
function findPendingByInvite(chatId, inviteLinkStr) {
  return findByInvite('pending', chatId, inviteLinkStr);
}

// Find a link that was already marked used for this chat + invite string
function findUsedByInvite(chatId, inviteLinkStr) {
  return findByInvite('used', chatId, inviteLinkStr);
}

function listByOwner(userId) {
  return parseAll(q('SELECT data FROM links WHERE owner = ? ORDER BY rowid').all(String(userId)));
}

// Pending links whose expiry has passed.
function listPendingExpired(now = new Date()) {
  return parseAll(q("SELECT data FROM links WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY rowid")
    .all(now.toISOString()));
}

function importLegacy(data) {
  q('DELETE FROM links').run();
  for (const [id, link] of Object.entries(data.links || {})) put({ ...link, id: link.id || id });
}

function exportLegacy() {
  const links = {};
  q('SELECT id, data FROM links ORDER BY rowid').all().forEach(r => { links[r.id] = JSON.parse(r.data); });
  return { links };
}

module.exports = { add, getById, update, findPendingByInvite, findUsedByInvite, listByOwner, listPendingExpired, importLegacy, exportLegacy };
