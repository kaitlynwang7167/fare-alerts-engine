'use strict';

/**
 * Minimal job queue with retry + exponential backoff + dead-letter list.
 * Interface mirrors what a Redis/BullMQ-backed queue provides, so the
 * transport can be swapped without touching producers/consumers.
 */
class JobQueue {
  constructor({ maxAttempts = 3, baseDelayMs = 100, sleep } = {}) {
    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.jobs = [];
    this.deadLetter = [];
    this.processed = 0;
    this.failed = 0;
  }

  enqueue(type, payload) {
    const job = { id: `job_${this.jobs.length + this.processed + this.deadLetter.length + 1}`,
      type, payload, attempts: 0, enqueuedAt: new Date().toISOString() };
    this.jobs.push(job);
    return job;
  }

  async drain(handler) {
    while (this.jobs.length) {
      const job = this.jobs.shift();
      let lastErr;
      for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
        job.attempts = attempt;
        try {
          await handler(job);
          this.processed++;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < this.maxAttempts) {
            await this.sleep(this.baseDelayMs * 2 ** (attempt - 1));
          }
        }
      }
      if (lastErr) {
        this.failed++;
        this.deadLetter.push({ ...job, error: String(lastErr.message || lastErr) });
      }
    }
    return { processed: this.processed, failed: this.failed, deadLetter: this.deadLetter.length };
  }

  stats() {
    return { queued: this.jobs.length, processed: this.processed,
      failed: this.failed, deadLetter: this.deadLetter.length };
  }
}

module.exports = { JobQueue };
