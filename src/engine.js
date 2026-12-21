'use strict';
const { shouldAlert, fareFingerprint } = require('./alerts');
const { JobQueue } = require('./queue');
const { createNotifier } = require('./notify');

/**
 * Ingestion pipeline: validate -> dedupe -> match watches ->
 * apply alert rule -> enqueue notification jobs.
 * Notifications are jobs, not inline sends, so a flaky email/push
 * provider retries with backoff instead of losing the alert.
 */
class FareEngine {
  constructor(store, { notify, queue } = {}) {
    this.store = store;
    this.queue = queue || new JobQueue();
    // Default delivery: webhook if ALERT_WEBHOOK_URL is set, else log.
    this.notify = notify || createNotifier();
    this.metrics = { ingested: 0, duplicates: 0, alerts: 0, suppressed: 0 };
  }

  validate(f) {
    const required = ['origin', 'destination', 'departDate', 'returnDate', 'price'];
    for (const k of required) {
      if (f[k] === undefined || f[k] === null || f[k] === '') {
        throw new Error(`missing field: ${k}`);
      }
    }
    if (!/^[A-Z]{3}$/.test(f.origin) || !/^[A-Z]{3}$/.test(f.destination)) {
      throw new Error('origin/destination must be 3-letter airport codes');
    }
    if (!(Number(f.price) > 0)) throw new Error('price must be positive');
    if (f.returnDate < f.departDate) throw new Error('returnDate before departDate');
    return { ...f, price: Number(f.price) };
  }

  async ingest(rawFare) {
    const fare = this.validate(rawFare);
    const fingerprint = fareFingerprint(fare);
    const inserted = this.store.insertFare(fare, fingerprint);
    this.metrics.ingested++;
    if (!inserted) {
      this.metrics.duplicates++;
      return { fingerprint, duplicate: true, alerts: [] };
    }

    const alerts = [];
    for (const watch of this.store.matchingWatches(fare)) {
      const decision = shouldAlert({
        price: fare.price,
        threshold: watch.threshold,
        minDrop: watch.min_drop,
        lastAlertedPrice: this.store.lastAlertedPrice(watch.id),
      });
      if (!decision.alert) { this.metrics.suppressed++; continue; }
      if (this.store.insertAlert(watch.id, fingerprint, fare.price, decision.reason)) {
        this.metrics.alerts++;
        const message =
          `${fare.origin}->${fare.destination} ${fare.departDate}..${fare.returnDate} ` +
          `$${fare.price.toFixed(2)}${fare.airline ? ' ' + fare.airline : ''} (${decision.reason})`;
        this.queue.enqueue('notify', { watchId: watch.id, price: fare.price, message });
        alerts.push({ watchId: watch.id, price: fare.price, reason: decision.reason, message });
      }
    }
    await this.queue.drain(this.notify);
    return { fingerprint, duplicate: false, alerts };
  }

  stats() {
    return { ...this.store.counts(), ...this.metrics, queue: this.queue.stats() };
  }
}

module.exports = { FareEngine };
