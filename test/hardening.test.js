'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/store');
const { FareEngine } = require('../src/engine');
const { JobQueue } = require('../src/queue');
const { TokenBucket } = require('../src/ratelimit');
const { seedWatches } = require('../src/seed');
const { runScan } = require('../src/scanner');
const { createNotifier } = require('../src/notify');
const { createServer } = require('../src/server');

const cheapOffer = (combo) => [{ price: 306.44, airline: 'JetBlue', stops: 0,
  origin: combo.origin, destination: combo.destination,
  departDate: combo.departDate, returnDate: combo.returnDate }];

test('scanner rotates through watches and persists cursor', async () => {
  const store = new Store(':memory:');
  seedWatches(store);
  const engine = new FareEngine(store, { notify: async () => {} });
  const seen = [];
  const offersFn = async (combo) => { seen.push(combo.destination); return cheapOffer(combo); };

  const first = await runScan({ store, engine, env: {}, offersFn, batchSize: 5 });
  assert.equal(first.dryRun, true); // no SERPAPI_KEY -> dry-run default
  assert.equal(first.scanned, 5);
  assert.equal(first.budgetUsed, 0); // dry-run consumes no live budget
  assert.equal(first.nextCursor, 5);

  const second = await runScan({ store, engine, env: {}, offersFn, batchSize: 5 });
  assert.equal(second.nextCursor, 10);
  assert.equal(seen.length, 10);
  // Rotation continues where it left off, no repeats within 10 scans.
  assert.equal(new Set(seen.slice(0, 6)).size, 1); // first 6 = CUN x 6 trips
  assert.equal(store.getScanState().total_scans, 10);
});

test('scanner ingests cheapest fare and alerts fire through engine', async () => {
  const store = new Store(':memory:');
  store.addWatch({ origin: 'JFK', destination: 'AUA', departDate: '2027-02-09',
    returnDate: '2027-02-16', threshold: 500, minDrop: 25 });
  const sent = [];
  const engine = new FareEngine(store,
    { notify: async (j) => sent.push(j.payload.message) });
  const offersFn = async (combo) => [
    { price: 450, airline: 'Delta', stops: 1 },
    ...cheapOffer(combo), // 306.44 is cheapest
  ];
  const summary = await runScan({ store, engine, env: {}, offersFn, batchSize: 1 });
  assert.equal(summary.alerts, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /306\.44/);
  // Re-scan of the same fare dedupes, no second alert.
  const again = await runScan({ store, engine, env: {}, offersFn, batchSize: 1 });
  assert.equal(again.duplicates, 1);
  assert.equal(again.alerts, 0);
});

test('scanner respects monthly live-call budget and month rollover', async () => {
  const store = new Store(':memory:');
  seedWatches(store);
  const engine = new FareEngine(store, { notify: async () => {} });
  const env = { SERPAPI_KEY: 'test-key', FREE_TIER_MONTHLY_CALLS: '3' };
  let calls = 0;
  const offersFn = async (combo) => { calls++; return cheapOffer(combo); };
  const dec = () => new Date('2026-12-15T12:00:00Z');

  const run = await runScan({ store, engine, env, offersFn, batchSize: 12, now: dec });
  assert.equal(run.dryRun, false);
  assert.equal(calls, 3); // stopped at budget, not batch size
  assert.equal(run.budgetUsed, 3);
  assert.equal(run.budgetRemaining, 0);
  assert.equal(run.budgetExhausted, true);

  const blocked = await runScan({ store, engine, env, offersFn, batchSize: 12, now: dec });
  assert.equal(blocked.scanned, 0);
  assert.equal(calls, 3);

  // New calendar month resets the persisted budget.
  const jan = await runScan({ store, engine, env, offersFn, batchSize: 2,
    now: () => new Date('2027-01-02T12:00:00Z') });
  assert.equal(jan.scanned, 2);
  assert.equal(jan.budgetUsed, 2);
  assert.equal(jan.budgetRemaining, 1);
});

test('webhook notifier posts JSON and queue retries on failure', async () => {
  const store = new Store(':memory:');
  store.addWatch({ origin: 'JFK', destination: 'AUA', departDate: '2027-02-09',
    returnDate: '2027-02-16', threshold: 500, minDrop: 25 });
  const posts = [];
  let attempts = 0;
  const fetchFn = async (url, opts) => {
    attempts++;
    posts.push({ url, body: JSON.parse(opts.body) });
    return attempts < 3 ? { ok: false, status: 503 } : { ok: true, status: 200 };
  };
  const notify = createNotifier(
    { env: { ALERT_WEBHOOK_URL: 'https://example.test/hook' }, fetchFn });
  const engine = new FareEngine(store, { notify,
    queue: new JobQueue({ maxAttempts: 3, baseDelayMs: 1, sleep: async () => {} }) });

  await engine.ingest({ origin: 'JFK', destination: 'AUA',
    departDate: '2027-02-09', returnDate: '2027-02-16', price: 306.44,
    airline: 'JetBlue', stops: 0, provider: 'test' });
  assert.equal(attempts, 3); // two 503s retried, third delivered
  assert.equal(posts[2].url, 'https://example.test/hook');
  assert.equal(posts[2].body.event, 'fare_alert');
  assert.equal(posts[2].body.price, 306.44);
  assert.equal(engine.stats().queue.processed, 1);
  assert.equal(engine.stats().queue.deadLetter, 0);
});

test('notifier falls back to structured log without webhook URL', async () => {
  const lines = [];
  const notify = createNotifier({ env: {}, log: (l) => lines.push(JSON.parse(l)) });
  await notify({ id: 'job_1', attempts: 1,
    payload: { watchId: 1, price: 306.44, message: 'JFK->AUA $306.44' } });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'alert');
  assert.equal(lines[0].delivery, 'log');
});

test('per-IP rate limit on POSTs; metrics expose http/cache/budget', async () => {
  const store = new Store(':memory:');
  const engine = new FareEngine(store, { notify: async () => {} });
  const ipLimiter = new TokenBucket({ capacity: 2, refillPerSecond: 0.01 });
  const logs = [];
  const server = createServer({ store, engine, ipLimiter,
    logger: (e) => logs.push(e) });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = () => fetch(`${base}/search-plan`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tripType: 'oneway', origin: 'JFK',
      destination: 'LHR', departDate: '2027-02-09', flexDepart: 0 }) });
  try {
    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 200);
    const limited = await post();
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.ok((await limited.json()).retryAfterSeconds >= 1);

    // GETs are not IP-limited.
    assert.equal((await fetch(`${base}/health`)).status, 200);

    const metrics = await (await fetch(`${base}/metrics`)).json();
    assert.ok(metrics.http.requestsTotal >= 4);
    assert.ok(metrics.http.requests['POST /search-plan 429'] >= 1);
    assert.ok(Array.isArray(metrics.http.latencyMs.buckets));
    assert.equal(typeof metrics.cache.hits, 'number');
    assert.equal(metrics.searchBudget.cap, 240);
    assert.equal(metrics.scanner.budgetRemaining, 240);

    // Structured request logs were emitted.
    assert.ok(logs.some((l) => l.event === 'http_request' && l.status === 429));
  } finally {
    server.close();
  }
});
