'use strict';

/**
 * Tiny in-process HTTP metrics registry (zero deps): request counts by
 * method/path/status and a latency histogram. Deliberately not
 * Prometheus-format — /metrics returns JSON like the rest of the API.
 * Counters reset on restart; that's fine for a single-instance deploy
 * and is documented as such.
 */
const LATENCY_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 500, 1000];

class HttpMetrics {
  constructor() {
    this.requests = new Map(); // "GET /health 200" -> count
    this.total = 0;
    this.latencyCount = 0;
    this.latencySumMs = 0;
    this.buckets = LATENCY_BUCKETS_MS.map((le) => ({ le, count: 0 }));
    this.overBucket = 0; // > largest bucket
  }

  record({ method, path, status, durationMs }) {
    const key = `${method} ${path} ${status}`;
    this.requests.set(key, (this.requests.get(key) || 0) + 1);
    this.total++;
    this.latencyCount++;
    this.latencySumMs += durationMs;
    const bucket = this.buckets.find((b) => durationMs <= b.le);
    if (bucket) bucket.count++; else this.overBucket++;
  }

  snapshot() {
    // Cumulative histogram (Prometheus-style le buckets).
    let cumulative = 0;
    const buckets = this.buckets.map((b) => {
      cumulative += b.count;
      return { leMs: b.le, count: cumulative };
    });
    buckets.push({ leMs: '+Inf', count: cumulative + this.overBucket });
    return {
      requestsTotal: this.total,
      requests: Object.fromEntries([...this.requests.entries()].sort()),
      latencyMs: {
        count: this.latencyCount,
        mean: this.latencyCount
          ? Math.round((this.latencySumMs / this.latencyCount) * 100) / 100 : 0,
        buckets,
      },
    };
  }
}

module.exports = { HttpMetrics, LATENCY_BUCKETS_MS };
