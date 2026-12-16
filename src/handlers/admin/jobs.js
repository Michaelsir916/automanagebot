const { q, tx } = require('./sqlite');
const { genId } = require('../utils/ids');

// Durable job queue. Unlike setInterval loops that only live in memory, a
// queued job survives restarts and keeps being retried (with exponential
// backoff + jitter) until it succeeds or runs out of attempts and is parked
// as "dead" for an admin to look at.
//
//   status: pending -> running -> done
//                         \-> pending (retry, runAt pushed back)
//                         \-> dead    (attempts exhausted)

const BASE_BACKOFF_MS = 30 * 1000;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const DONE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const parse = row => (row ? JSON.parse(row.data) : null);
const parseAll = rows => rows.map(parse);

function put(job) {
  q(`INSERT INTO jobs(id, status, run_at, dedupe_key, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, run_at = excluded.run_at,
       dedupe_key = excluded.dedupe_key, updated_at = excluded.updated_at, data = excluded.data`)
    .run(job.id, job.status, job.runAt || null, job.dedupeKey || null, job.updatedAt || null, JSON.stringify(job));
}

function get(id) {
  return parse(q('SELECT data FROM jobs WHERE id = ?').get(id));
}

// attempt is 1-based (the attempt that just failed).
function backoffMs(attempt, rand = Math.random) {
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1));
  return Math.round(exp * (0.5 + rand() * 0.5)); // 50-100% of the cap = jitter
}

// A job with the same dedupeKey that is still pending/running is returned
// instead of creating a duplicate.
function enqueue(type, payload, { dedupeKey = null, runAt = null, maxAttempts = 6 } = {}) {
  if (dedupeKey) {
    const existing = parse(q("SELECT data FROM jobs WHERE dedupe_key = ? AND status IN ('pending', 'running') LIMIT 1").get(dedupeKey));
    if (existing) return { job: existing, created: false };
  }
  const now = new Date().toISOString();
  const job = {
    id: genId('job'), type, payload, dedupeKey,
    status: 'pending', attempts: 0, maxAttempts,
    runAt: runAt || now, createdAt: now, updatedAt: now, lastError: null, deadNotified: false
  };
  put(job);
  return { job, created: true };
}

// Marks due jobs as running and returns them (one transaction).
function claimDue(now = new Date(), limit = 20) {
  return tx(() => {
    const due = parseAll(q("SELECT data FROM jobs WHERE status = 'pending' AND run_at <= ? ORDER BY run_at LIMIT ?")
      .all(now.toISOString(), limit));
    for (const j of due) {
      j.status = 'running';
      j.startedAt = now.toISOString();
      j.updatedAt = now.toISOString();
      put(j);
    }
    return due;
  });
}

function complete(id, result = '') {
  const j = get(id);
  if (!j) return null;
  j.status = 'done';
  j.result = String(result).slice(0, 200);
  j.updatedAt = new Date().toISOString();
  put(j);
  return j;
}

// Record a failed attempt. Returns the updated job; status is 'dead' once
// attempts are exhausted (or immediately when fatal is true).
function fail(id, error, { fatal = false, now = new Date(), rand = Math.random } = {}) {
  const j = get(id);
  if (!j) return null;
  j.attempts += 1;
  j.lastError = String(error).slice(0, 300);
  j.updatedAt = now.toISOString();
  if (fatal || j.attempts >= j.maxAttempts) {
    j.status = 'dead';
  } else {
    j.status = 'pending';
    j.runAt = new Date(now.getTime() + backoffMs(j.attempts, rand)).toISOString();
  }
  put(j);
  return j;
}

// After a crash/restart, jobs left "running" would never be picked up again.
function recoverStuck(now = new Date(), timeoutMs = 5 * 60 * 1000) {
  return tx(() => {
    let n = 0;
    for (const j of list('running')) {
      if (now - new Date(j.startedAt || j.updatedAt) > timeoutMs) {
        j.status = 'pending';
        j.updatedAt = now.toISOString();
        put(j);
        n += 1;
      }
    }
    return n;
  });
}

function requeueDead(id = null) {
  return tx(() => {
    let n = 0;
    for (const j of list('dead')) {
      if (id && j.id !== id) continue;
      j.status = 'pending';
      j.attempts = 0;
      j.runAt = new Date().toISOString();
      j.deadNotified = false;
      put(j);
      n += 1;
    }
    return n;
  });
}

function markDeadNotified(id) {
  const j = get(id);
  if (j) { j.deadNotified = true; put(j); }
}

function purgeDone(now = new Date()) {
  return q("DELETE FROM jobs WHERE status = 'done' AND updated_at < ?").run(new Date(now.getTime() - DONE_KEEP_MS).toISOString()).changes;
}

function patchPayload(id, patch) {
  const j = get(id);
  if (!j) return null;
  j.payload = { ...j.payload, ...patch };
  put(j);
  return j;
}

function list(status = null) {
  return parseAll(status
    ? q('SELECT data FROM jobs WHERE status = ? ORDER BY rowid').all(status)
    : q('SELECT data FROM jobs ORDER BY rowid').all());
}

function counts() {
  const c = { pending: 0, running: 0, done: 0, dead: 0 };
  for (const r of q('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all()) c[r.status] = r.n;
  return c;
}

function importLegacy(data) {
  q('DELETE FROM jobs').run();
  for (const j of data.jobs || []) put(j);
}

function exportLegacy() {
  return { jobs: list() };
}

module.exports = {
  enqueue, claimDue, complete, fail, recoverStuck, requeueDead, markDeadNotified,
  purgeDone, patchPayload, list, counts, backoffMs, importLegacy, exportLegacy
};
