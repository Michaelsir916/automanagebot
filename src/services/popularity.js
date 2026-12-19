const subscriptionsDb = require('../db/subscriptions');

const WINDOW_DAYS = 30;
const MIN_SALES = 3;

// The plan members bought most in the last 30 days (at least 3 purchases),
// counted once per purchase (a bundle has one subscription per channel).
// Returns a plan id or null. Used only for the "Popular" tag.
function popularPlanId(now = Date.now()) {
  const since = now - WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const seen = new Set();
  const counts = new Map();
  for (const s of subscriptionsDb.listAll()) {
    if (!s.planId || !s.groupId || seen.has(s.groupId)) continue;
    if (new Date(s.startedAt).getTime() < since) continue;
    seen.add(s.groupId);
    counts.set(s.planId, (counts.get(s.planId) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [planId, n] of counts) {
    if (n > bestCount) { best = planId; bestCount = n; }
  }
  return bestCount >= MIN_SALES ? best : null;
}

module.exports = { popularPlanId, WINDOW_DAYS, MIN_SALES };
