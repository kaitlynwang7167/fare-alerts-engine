'use strict';
/**
 * Zero-dependency load test. Spawns the server on a local port (or hits
 * --url=... if given), seeds one watch + fare, then runs a fixed mix of
 * read/write requests at fixed concurrency for a fixed duration and
 * reports throughput + latency percentiles.
 *
 *   node scripts/loadtest.js [--duration=10] [--concurrency=20] [--url=http://host:port]
 *
 * The request mix mirrors UI/API traffic: health, metrics, cheapest,
 * alerts, search-plan expansion, and duplicate fare ingestion (the
 * dedupe path scanners hit most). The spawned server gets raised rate
 * limits (env below) so the test measures server capacity, not the
 * limiter; pass --default-limits to measure behavior under production
 * defaults instead (expect many 429s on POSTs — that's the limiter
 * doing its job). Either way, statuses are reported, not hidden.
 */
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const args = Object.fromEntries(process.argv.slice(2)
  .filter((a) => a.startsWith('--'))
  .map((a) => { const [k, v] = a.slice(2).split('='); return [k, v ?? 'true']; }));
const DURATION_S = Number(args.duration || 10);
const CONCURRENCY = Number(args.concurrency || 20);

const FARE = { origin: 'JFK', destination: 'AUA', departDate: '2027-02-09',
  returnDate: '2027-02-16', price: 306.44, airline: 'JetBlue', stops: 0,
  provider: 'loadtest' };
const MIX = [
  { method: 'GET', path: '/health' },
  { method: 'GET', path: '/metrics' },
  { method: 'GET', path: '/cheapest' },
  { method: 'GET', path: '/alerts' },
  { method: 'GET', path: '/watches' },
  { method: 'POST', path: '/search-plan', body: { tripType: 'roundtrip',
    origin: 'JFK', destination: 'AUA', departDate: '2027-02-09',
    returnDate: '2027-02-16', flexDepart: 2, flexReturn: 2 } },
  { method: 'POST', path: '/fares', body: FARE }, // duplicate after first
];

function request(agent, base, { method, path: p, body }) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(base + p, { method, agent,
      headers: payload ? { 'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload) } : {} }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode,
        ms: Number(process.hrtime.bigint() - started) / 1e6 }));
    });
    req.on('error', () => resolve({ status: 0,
      ms: Number(process.hrtime.bigint() - started) / 1e6 }));
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForHealth(base, agent) {
  for (let i = 0; i < 100; i++) {
    const r = await request(agent, base, { method: 'GET', path: '/health' });
    if (r.status === 200) return;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  throw new Error('server did not become healthy');
}

(async () => {
  let child = null;
  let base = args.url;
  if (!base) {
    const port = 3400 + Math.floor(Math.random() * 500);
    base = `http://127.0.0.1:${port}`;
    const limitEnv = args['default-limits'] ? {} : {
      POST_RATE_CAPACITY: '100000', POST_RATE_REFILL_PER_SECOND: '100000',
      FARE_INGEST_CAPACITY: '100000', FARE_INGEST_REFILL_PER_SECOND: '100000',
    };
    child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')],
      { env: { ...process.env, ...limitEnv, PORT: String(port), DB_PATH: ':memory:' },
        stdio: 'ignore' });
  }
  const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
  try {
    await waitForHealth(base, agent);
    await request(agent, base, { method: 'POST', path: '/watches',
      body: { origin: 'JFK', destination: 'AUA', departDate: '2027-02-09',
        returnDate: '2027-02-16' } });
    await request(agent, base, { method: 'POST', path: '/fares', body: FARE });

    const latencies = [];
    const statuses = {};
    const deadline = Date.now() + DURATION_S * 1000;
    let counter = 0;
    const worker = async () => {
      while (Date.now() < deadline) {
        const spec = MIX[counter++ % MIX.length];
        const r = await request(agent, base, spec);
        latencies.push(r.ms);
        statuses[r.status] = (statuses[r.status] || 0) + 1;
      }
    };
    const startedAt = Date.now();
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    const elapsedS = (Date.now() - startedAt) / 1000;

    latencies.sort((a, b) => a - b);
    const pct = (p) => Math.round(
      latencies[Math.min(latencies.length - 1,
        Math.floor((p / 100) * latencies.length))] * 100) / 100;
    console.log(JSON.stringify({
      target: base, durationS: Math.round(elapsedS * 100) / 100,
      concurrency: CONCURRENCY, requests: latencies.length,
      requestsPerSecond: Math.round(latencies.length / elapsedS),
      latencyMs: { p50: pct(50), p95: pct(95), p99: pct(99),
        max: Math.round(latencies[latencies.length - 1] * 100) / 100 },
      statuses,
    }, null, 2));
  } finally {
    agent.destroy();
    if (child) child.kill();
  }
})().catch((err) => { console.error(err); process.exit(1); });
