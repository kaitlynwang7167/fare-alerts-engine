'use strict';

/**
 * Alert delivery. If ALERT_WEBHOOK_URL is set, each alert job is POSTed
 * as JSON to that URL; a non-2xx response (or network error) throws, so
 * the JobQueue retries with exponential backoff and dead-letters after
 * maxAttempts — a flaky webhook delays alerts, never loses them silently.
 * Without a webhook URL, alerts are logged as structured JSON (the
 * log-only fallback). No secrets live in code; the URL comes from env.
 */
function createNotifier({ env = process.env, fetchFn = fetch, log = console.log } = {}) {
  const url = env.ALERT_WEBHOOK_URL;
  if (!url) {
    return async (job) => {
      log(JSON.stringify({ ts: new Date().toISOString(), event: 'alert',
        delivery: 'log', ...job.payload }));
    };
  }
  return async (job) => {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'fare_alert', jobId: job.id,
        attempt: job.attempts, ...job.payload }),
    });
    if (!res.ok) throw new Error(`alert webhook responded ${res.status}`);
  };
}

module.exports = { createNotifier };
