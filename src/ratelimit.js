'use strict';

/** Token-bucket rate limiter, one bucket per provider/key. */
class TokenBucket {
  constructor({ capacity = 30, refillPerSecond = 1, now = () => Date.now() } = {}) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.now = now;
    this.buckets = new Map();
  }

  tryConsume(key = 'default', cost = 1) {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) { b = { tokens: this.capacity, updatedAt: t }; this.buckets.set(key, b); }
    const elapsed = (t - b.updatedAt) / 1000;
    b.tokens = Math.min(this.capacity, b.tokens + elapsed * this.refillPerSecond);
    b.updatedAt = t;
    if (b.tokens < cost) {
      return { allowed: false, retryAfterSeconds: Math.ceil((cost - b.tokens) / this.refillPerSecond) };
    }
    b.tokens -= cost;
    return { allowed: true, remaining: Math.floor(b.tokens) };
  }
}

module.exports = { TokenBucket };
