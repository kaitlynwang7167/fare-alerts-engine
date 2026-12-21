'use strict';
const crypto = require('node:crypto');

/**
 * Alert rule (the product logic):
 *   alert iff price < threshold
 *         AND (never alerted for this watch+route+dates
 *              OR price <= lastAlertedPrice - minDrop)
 * This is what keeps a fare watch from spamming the same $487 fare
 * every scan cycle: a repeat only re-alerts on a meaningful drop.
 */
function shouldAlert({ price, threshold, minDrop = 25, lastAlertedPrice = null }) {
  if (!(price < threshold)) return { alert: false, reason: 'above_threshold' };
  if (lastAlertedPrice === null || lastAlertedPrice === undefined) {
    return { alert: true, reason: 'first_under_threshold' };
  }
  if (price <= lastAlertedPrice - minDrop) {
    return { alert: true, reason: 'price_drop', drop: round2(lastAlertedPrice - price) };
  }
  return { alert: false, reason: 'not_enough_drop', drop: round2(lastAlertedPrice - price) };
}

/** Stable fingerprint for a fare observation; identical re-scans dedupe. */
function fareFingerprint(f) {
  const key = [f.origin, f.destination, f.departDate, f.returnDate,
    f.airline || '', f.stops ?? '', Number(f.price).toFixed(2)].join('|');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

function round2(n) { return Math.round(n * 100) / 100; }

module.exports = { shouldAlert, fareFingerprint, round2 };
