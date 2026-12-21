'use strict';
const http = require('node:http');
const { Store } = require('./store');
const { FareEngine } = require('./engine');
const { TokenBucket } = require('./ratelimit');
const { buildSearchPlan } = require('./search');
const { searchFlights } = require('./providers');
const fs = require('node:fs');
const path = require('node:path');
const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function createServer({ store, engine, limiter } = {}) {
  store = store || new Store(process.env.DB_PATH || ':memory:');
  engine = engine || new FareEngine(store);
  // Provider ingestion budget: burst 30, refill 1/sec per provider key.
  limiter = limiter || new TokenBucket({ capacity: 30, refillPerSecond: 1 });

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readJson = (req) => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(INDEX_HTML);
      }
      if (req.method === 'POST' && url.pathname === '/search-plan') {
        return send(res, 200, buildSearchPlan(await readJson(req)));
      }
      if (req.method === 'POST' && url.pathname === '/flight-search') {
        const plan = buildSearchPlan(await readJson(req));
        return send(res, 200, await searchFlights(plan));
      }
      if (req.method === 'POST' && url.pathname === '/watches/from-search') {
        const body = await readJson(req);
        const plan = buildSearchPlan(body);
        let created = 0;
        for (const c of plan.combos) {
          if (store.addWatch({ origin: c.origin, destination: c.destination,
            departDate: c.departDate, returnDate: c.returnDate || c.departDate,
            threshold: body.threshold ?? 500, minDrop: body.minDrop ?? 25,
            tripType: c.tripType }).created) created++;
        }
        return send(res, 201, { created, comboCount: plan.comboCount,
          threshold: body.threshold ?? 500 });
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/metrics') {
        return send(res, 200, engine.stats());
      }
      if (req.method === 'GET' && url.pathname === '/watches') {
        return send(res, 200, { watches: store.listWatches() });
      }
      if (req.method === 'POST' && url.pathname === '/watches') {
        const w = await readJson(req);
        if (!w.origin || !w.destination || !w.departDate || !w.returnDate) {
          return send(res, 400, { error: 'origin, destination, departDate, returnDate required' });
        }
        return send(res, 201, store.addWatch(w));
      }
      if (req.method === 'POST' && url.pathname === '/fares') {
        const fare = await readJson(req);
        const gate = limiter.tryConsume(fare.provider || 'manual');
        if (!gate.allowed) {
          res.setHeader('retry-after', gate.retryAfterSeconds);
          return send(res, 429, { error: 'rate limited', retryAfterSeconds: gate.retryAfterSeconds });
        }
        const result = await engine.ingest(fare);
        return send(res, result.duplicate ? 200 : 201, result);
      }
      if (req.method === 'GET' && url.pathname === '/alerts') {
        return send(res, 200, { alerts: store.listAlerts() });
      }
      if (req.method === 'GET' && url.pathname === '/cheapest') {
        return send(res, 200, { cheapest: store.cheapest() });
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 400, { error: String(err.message || err) });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, () => console.log(`fare-alerts-engine listening on :${port}`));
}

module.exports = { createServer };
