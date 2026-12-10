const settingsDb = require('../db/settings');
const couponsDb = require('../db/coupons');
const subscriptionsDb = require('../db/subscriptions');
const adminsDb = require('../db/admins');

// Members choose how many days they want, within these limits.
const MIN_DAYS = 1;
const MAX_DAYS = 365;

// "7" -> 7. Anything else (decimals, 0, negatives, text, too many days) -> null.
function parseDays(text) {
  const s = String(text).trim();
  if (!/^\d{1,3}$/.test(s)) return null;
  const n = Number(s);
  return n >= MIN_DAYS && n <= MAX_DAYS ? n : null;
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

module.exports = { quote, renewalPrice, basePrice, daysFor, parseDays, MIN_DAYS, MAX_DAYS };
