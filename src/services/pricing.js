const settingsDb = require('../db/settings');
const couponsDb = require('../db/coupons');
const subscriptionsDb = require('../db/subscriptions');
const adminsDb = require('../db/admins');

// Members choose how many days they want, within these limits.
const MIN_DAYS = 1;
const MAX_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

function wholeInRange(v, lo, hi) {
  const n = Number(v);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
}

// A plan can narrow the global range (admin "Day rules"): { min, max }.
function limitsFor(plan) {
  const min = wholeInRange(plan && plan.minDays, MIN_DAYS, MAX_DAYS) || MIN_DAYS;
  const max = wholeInRange(plan && plan.maxDays, MIN_DAYS, MAX_DAYS) || MAX_DAYS;
  return { min, max: Math.max(min, max) };
}

// One-tap day choices for the "how many days" prompt: the admin's list,
// kept inside the plan's limits; default is a single 7-day button.
function quickDaysFor(plan) {
  const { min, max } = limitsFor(plan);
  const raw = plan && Array.isArray(plan.quickDays) && plan.quickDays.length ? plan.quickDays : [7];
  const picks = Array.from(new Set(raw.map(Number).filter(n => Number.isInteger(n) && n >= min && n <= max)))
    .sort((a, b) => a - b).slice(0, 6);
  return picks.length ? picks : [Math.min(Math.max(7, min), max)];
}

// "7" -> 7. Anything else (decimals, 0, negatives, text, too many days) -> null.
// With a plan, that plan's own limits apply.
function parseDays(text, plan = null) {
  const s = String(text).trim();
  if (!/^\d{1,3}$/.test(s)) return null;
  const n = Number(s);
  const { min, max } = limitsFor(plan);
  return n >= min && n <= max ? n : null;
}

// Admin rules that can stop a purchase for this member right now:
//   extendRule 'after_expiry' -> no top-up while they still have this plan
//   maxTotalDays              -> remaining days + new days may not exceed it
// Returns null (fine) or { reason, ... } for the message to show.
function purchaseBlock(plan, userId, days, now = new Date()) {
  const group = subscriptionsDb.findActiveGroupByPlan(userId, plan.id);
  if (group && plan.extendRule === 'after_expiry') {
    return { reason: 'after_expiry', until: group.expiresAt };
  }
  const maxTotal = Number(plan.maxTotalDays) || 0;
  if (maxTotal > 0 && days > 0) {
    const remaining = group ? Math.max(0, Math.ceil((new Date(group.expiresAt) - now) / DAY_MS)) : 0;
    if (remaining + days > maxTotal) {
      return { reason: 'max_total', remaining, maxTotal, allowed: Math.max(0, maxTotal - remaining) };
    }
  }
  return null;
}

// A plan or channel is priced per day (`perDay: true`, `price` = Stars per day)
// or has one fixed length (`durationDays`, `price` = the whole price). Trial
// plans and items created by older versions are fixed.
function daysFor(item, chosenDays) {
  return item.perDay ? (chosenDays || 1) : item.durationDays;
}

// Admins see the item's test price (a flat price, whatever the days) so they can
// try the whole flow cheaply. Test prices never get extra discounts.
function basePrice(item, userId, days) {
  if (adminsDb.isAdmin(userId) && item.testPrice !== undefined && item.testPrice !== null) {
    return { base: item.testPrice, isTest: true };
  }
  return { base: item.perDay ? item.price * days : item.price, isTest: false };
}

// One place that decides what a user pays, used by the plan screen, the
// confirm screen, the actual purchase, and the auto-renew job - so they can
// never disagree.
//
//   quote(plan, userId, couponCode?, chosenDays?) -> {
//     days, base, renewPct, renewOff, coupon, couponOff, couponError, final, isRenewal, isTest
//   }
// chosenDays only matters for per-day plans (the member's choice).
function quote(plan, userId, couponCode = null, chosenDays = null) {
  const days = daysFor(plan, chosenDays);
  const { base, isTest } = basePrice(plan, userId, days);
  const settings = settingsDb.load();

  let renewOff = 0;
  let isRenewal = false;
  const renewPct = Number(settings.renewDiscountPct) || 0;
  if (!isTest && !plan.oncePerUser && renewPct > 0 && subscriptionsDb.hasHadPlan(userId, plan.id)) {
    isRenewal = true;
    renewOff = Math.min(base, Math.floor(base * renewPct / 100));
  }

  let coupon = null;
  let couponOff = 0;
  let couponError = null;
  if (couponCode && !isTest) {
    const v = couponsDb.validate(couponCode, userId, plan.id);
    if (v.ok) {
      coupon = v.coupon;
      couponOff = couponsDb.discountFor(coupon, base - renewOff);
    } else {
      couponError = v.reason;
    }
  }

  const final = Math.max(0, base - renewOff - couponOff);
  return { days, base, isTest, isRenewal, renewPct, renewOff, coupon, couponOff, couponError, final };
}

// Price the auto-renew job charges (renewal discount applies, no coupon).
function renewalPrice(plan, userId, days) {
  return quote(plan, userId, null, days).final;
}

module.exports = { quote, renewalPrice, basePrice, daysFor, parseDays, limitsFor, quickDaysFor, purchaseBlock, MIN_DAYS, MAX_DAYS };
