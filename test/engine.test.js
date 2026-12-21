'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/store');
const { FareEngine } = require('../src/engine');
const { shouldAlert, fareFingerprint } = require('../src/alerts');
const { JobQueue } = require('../src/queue');
const { TokenBucket } = require('../src/ratelimit');
const { seedWatches, SAMPLE_FARES } = require('../src/seed');
const { createServer } = require('../src/server');

const fare = (price, extra = {}) => ({ origin: 'JFK', destination: 'AUA',
  departDate: '2027-02-09', returnDate: '2027-02-16', price, airline: 'JetBlue',
  stops: 0, provider: 'test', ...extra });

test('alert rule: threshold, first hit, drop, suppression', () => {
  assert.equal(shouldAlert({ price: 600, threshold: 500 }).alert, false);
  assert.equal(shouldAlert({ price: 500, threshold: 500 }).alert, false); // strictly under
  assert.equal(shouldAlert({ price: 499, threshold: 500 }).reason, 'first_under_threshold');
  assert.equal(shouldAlert({ price: 480, threshold: 500, lastAlertedPrice: 499 }).alert, false);
  assert.equal(shouldAlert({ price: 474, threshold: 500, lastAlertedPrice: 499 }).reason, 'price_drop');
});

test('fingerprint is stable and price-sensitive', () => {
  assert.equal(fareFingerprint(fare(306.44)), fareFingerprint(fare(306.44)));
  assert.notEqual(fareFingerprint(fare(306.44)), fareFingerprint(fare(300)));
});

test('engine dedupes re-scans and suppresses small drops', async () => {
  const store = new Store(':memory:');
  const sent = [];
  const engine = new FareEngine(store, { notify: async (j) => sent.push(j.payload.message) });
  store.addWatch({ origin: 'JFK', destination: 'AUA', departDate: '2027-02-09',
    returnDate: '2027-02-16', threshold: 500, minDrop: 25 });

  assert.equal((await engine.ingest(fare(306.44))).alerts.length, 1);
  assert.equal((await engine.ingest(fare(306.44))).duplicate, true);
  assert.equal((await engine.ingest(fare(300))).alerts.length, 0);   // $6.44 drop
  assert.equal((await engine.ingest(fare(270))).alerts.length, 1);   // $36.44 drop
  assert.equal((await engine.ingest(fare(718, { destination: 'LIS' }))).alerts.length, 0);
  assert.equal(sent.length, 2);
  assert.deepEqual(engine.stats().alerts, 2);
});

test('validation rejects bad fares', async () => {
  const engine = new FareEngine(new Store(':memory:'));
  await assert.rejects(() => engine.ingest(fare(-5)), /price/);
  await assert.rejects(() => engine.ingest(fare(100, { origin: 'JFKK' })), /airport/);
  await assert.rejects(() => engine.ingest({ origin: 'JFK' }), /missing/);
});

test('queue retries with backoff then dead-letters', async () => {
  const q = new JobQueue({ maxAttempts: 3, baseDelayMs: 1, sleep: async () => {} });
  let calls = 0;
  q.enqueue('flaky', {});
  q.enqueue('doomed', {});
  const stats = await q.drain(async (job) => {
    if (job.type === 'flaky' && ++calls < 3) throw new Error('transient');
    if (job.type === 'doomed') throw new Error('permanent');
  });
  assert.equal(stats.processed, 1);
  assert.equal(stats.deadLetter, 1);
  assert.equal(q.deadLetter[0].attempts, 3);
});

test('token bucket limits and refills', () => {
  let now = 0;
  const bucket = new TokenBucket({ capacity: 2, refillPerSecond: 1, now: () => now });
  assert.equal(bucket.tryConsume('duffel').allowed, true);
  assert.equal(bucket.tryConsume('duffel').allowed, true);
  assert.equal(bucket.tryConsume('duffel').allowed, false);
  assert.equal(bucket.tryConsume('other').allowed, true); // per-key isolation
  now += 2000;
  assert.equal(bucket.tryConsume('duffel').allowed, true);
});

test('seed creates 114 watches idempotently; sample fares alert twice for AUA', async () => {
  const store = new Store(':memory:');
  assert.equal(seedWatches(store), 114);
  assert.equal(seedWatches(store), 0);
  const engine = new FareEngine(store, { notify: async () => {} });
  let alerts = 0;
  for (const f of SAMPLE_FARES) alerts += (await engine.ingest(f)).alerts.length;
  assert.equal(alerts, 3); // AUA first + AUA drop + SDQ first
});

test('HTTP API: watch, ingest, alerts, metrics, 429', async () => {
  const store = new Store(':memory:');
  const engine = new FareEngine(store, { notify: async () => {} });
  const limiter = new TokenBucket({ capacity: 100, refillPerSecond: 100 });
  const server = createServer({ store, engine, limiter });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/watches`, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ origin: 'JFK', destination: 'AUA',
        departDate: '2027-02-09', returnDate: '2027-02-16' }) });
    assert.equal(res.status, 201);

    res = await fetch(`${base}/fares`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(fare(306.44)) });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).alerts.length, 1);

    res = await fetch(`${base}/alerts`);
    assert.equal((await res.json()).alerts.length, 1);

    res = await fetch(`${base}/metrics`);
    const metrics = await res.json();
    assert.equal(metrics.watches, 1);
    assert.equal(metrics.alerts, 1);
  } finally {
    server.close();
  }
});

const { buildSearchPlan } = require('../src/search');

test('search plan: one-way flex expands dates, provider links present', () => {
  const plan = buildSearchPlan({ tripType: 'oneway', origin: 'jfk', destination: 'lhr',
    departDate: '2027-02-09', flexDepart: 5 });
  assert.equal(plan.comboCount, 11);
  assert.equal(plan.combos[0].departDate, '2027-02-04');
  assert.equal(plan.combos[10].departDate, '2027-02-14');
  assert.equal(plan.combos[0].providers.length, 5);
  assert.match(plan.combos[0].providers[0].url, /google\.com\/travel\/flights/);
});

test('search plan: round-trip flex both ends, invalid combos dropped', () => {
  const plan = buildSearchPlan({ tripType: 'roundtrip', origin: 'JFK', destination: 'AUA',
    departDate: '2027-02-09', returnDate: '2027-02-16', flexDepart: 3, flexReturn: 2 });
  assert.equal(plan.comboCount, 35); // 7 x 5, all return >= depart
  assert.throws(() => buildSearchPlan({ tripType: 'roundtrip', origin: 'JFK',
    destination: 'AUA', departDate: '2027-02-09', returnDate: '2027-02-16', flexDepart: 6 }), /0-5/);
  assert.throws(() => buildSearchPlan({ tripType: 'oneway', origin: 'JFK',
    destination: 'JFK', departDate: '2027-02-09' }), /differ/);
});

const { searchFlights, mapDuffelOffer, mapAmadeusOffer } = require('../src/providers');

test('metasearch: demo offers carry sorted booking options', async () => {
  const plan = buildSearchPlan({ tripType: 'roundtrip', origin: 'JFK', destination: 'AUA',
    departDate: '2027-02-09', returnDate: '2027-02-16', flexDepart: 2, flexReturn: 0 });
  const r = await searchFlights(plan, { env: {} });
  assert.equal(r.provider, 'demo');
  assert.equal(r.live, false);
  assert.equal(r.totalOffers, 15); // 5 combos x 3
  assert.ok(r.offers[0].price <= r.offers[1].price);
  const opts = r.offers[0].bookingOptions;
  assert.ok(opts.length >= 4);
  assert.ok(opts[0].price <= opts[1].price);
  assert.ok(opts.some((o) => o.seller === 'Kayak'));
  assert.equal(Object.keys(r.calendar).length, 5);
});

test('duffel + amadeus offer mappers normalize shape', () => {
  const combo = { origin: 'JFK', destination: 'AUA', departDate: '2027-02-09',
    returnDate: '2027-02-16', tripType: 'roundtrip' };
  const d = mapDuffelOffer({ id: 'off_1', total_amount: '306.44', total_currency: 'USD',
    owner: { name: 'JetBlue' }, slices: [{ segments: [
      { departing_at: '2027-02-09T08:05:00', operating_carrier: { iata_code: 'B6' },
        operating_carrier_flight_number: '123' }] }] }, combo);
  assert.equal(d.price, 306.44); assert.equal(d.stops, 0); assert.equal(d.source, 'duffel');
  const a = mapAmadeusOffer({ id: '1', price: { grandTotal: '369.93', currency: 'USD' },
    itineraries: [{ segments: [
      { carrierCode: 'AA', number: '100', departure: { at: '2027-02-09T07:00:00' } },
      { carrierCode: 'AA', number: '200', departure: { at: '2027-02-09T12:00:00' } }] }] },
    combo, { carriers: { AA: 'American Airlines' } });
  assert.equal(a.airline, 'American Airlines'); assert.equal(a.stops, 1);
});

test('SerpApi mapper normalizes Google Flights shape', () => {
  const { mapSerpApiFlight, activeProvider } = require('../src/providers');
  const combo = { origin: 'JFK', destination: 'AUA', departDate: '2027-02-09',
    returnDate: '2027-02-16', tripType: 'roundtrip' };
  const o = mapSerpApiFlight({ price: 306, total_duration: 275, flights: [
    { airline: 'JetBlue', flight_number: 'B6 123',
      departure_airport: { id: 'JFK', time: '2027-02-09 08:05' } }] }, combo);
  assert.equal(o.airline, 'JetBlue'); assert.equal(o.price, 306);
  assert.equal(o.stops, 0); assert.equal(o.departTime, '08:05');
  assert.equal(activeProvider({ SERPAPI_KEY: 'x' }), 'serpapi');
});
