'use strict';
const { demoOffers, serpApiOffers } = require('./providers');

/**
 * Scanner worker: rotates round-robin through all watches, fetching the
 * cheapest current fare per watch and ingesting it through the engine so
 * the normal dedupe/alert rules fire.
 *
 * Budget discipline is the point. SerpApi's free tier is 250 searches/
 * month; the scanner caps itself at FREE_TIER_MONTHLY_CALLS (default 240)
 * live calls per calendar month, persisted in SQLite (scan_state) so
 * restarts and overlapping cron runs share one budget. With 114 watches,
 * 240 calls ≈ two full rotations a month (~8 watches/day). Each run
 * scans one batch (SCAN_BATCH_SIZE, default 12) starting where the last
 * run left off; the cursor is persisted too.
 *
 * Without SERPAPI_KEY the scanner runs in dry-run mode: it uses the
 * deterministic demo offers (provider 'demo-scan', clearly not live
 * fares), consumes no budget, and still ingests through the engine so
 * the full pipeline is exercised. Pass dryRun:false explicitly only
 * with a key configured.
 */
async function runScan({ store, engine, env = process.env, fetchFn = fetch,
  offersFn, batchSize, dryRun, now = () => new Date() } = {}) {
  const cap = Number(env.FREE_TIER_MONTHLY_CALLS || 240);
  const batch = batchSize ?? Number(env.SCAN_BATCH_SIZE || 12);
  const isDryRun = dryRun ?? !env.SERPAPI_KEY;
  const fetchOffers = offersFn || (isDryRun
    ? async (combo) => demoOffers(combo)
    : (combo) => serpApiOffers(combo, env.SERPAPI_KEY, fetchFn));

  const watches = store.listWatches();
  const state = store.getScanState();
  const month = now().toISOString().slice(0, 7);
  let budgetUsed = state.budget_month === month ? state.budget_used : 0;
  let cursor = watches.length ? state.cursor % watches.length : 0;

  const summary = { dryRun: isDryRun, month, budgetCap: cap,
    watchesTotal: watches.length, scanned: 0, ingested: 0, duplicates: 0,
    alerts: 0, skippedNoOffers: 0, budgetExhausted: false, errors: [] };

  for (let i = 0; i < Math.min(batch, watches.length); i++) {
    if (!isDryRun && budgetUsed >= cap) { summary.budgetExhausted = true; break; }
    const watch = watches[cursor];
    cursor = (cursor + 1) % watches.length;
    const combo = { origin: watch.origin, destination: watch.destination,
      departDate: watch.depart_date, returnDate: watch.return_date,
      tripType: watch.trip_type || 'roundtrip' };
    let offers;
    try {
      // Count the call before making it: a failed live call may still
      // have consumed provider quota, so budget conservatively.
      if (!isDryRun) budgetUsed++;
      offers = await fetchOffers(combo);
    } catch (err) {
      summary.errors.push({ watchId: watch.id, error: String(err.message || err) });
      continue;
    }
    summary.scanned++;
    if (!offers.length) { summary.skippedNoOffers++; continue; }
    const cheapest = offers.reduce((a, b) => (b.price < a.price ? b : a));
    const result = await engine.ingest({
      origin: combo.origin, destination: combo.destination,
      departDate: combo.departDate, returnDate: combo.returnDate,
      price: cheapest.price, airline: cheapest.airline, stops: cheapest.stops,
      provider: isDryRun ? 'demo-scan' : 'serpapi-scan',
    });
    summary.ingested++;
    if (result.duplicate) summary.duplicates++;
    summary.alerts += result.alerts.length;
  }

  store.saveScanState({ cursor, budgetMonth: month, budgetUsed,
    totalScans: state.total_scans + summary.scanned,
    lastRunAt: now().toISOString() });
  summary.budgetUsed = budgetUsed;
  summary.budgetRemaining = Math.max(0, cap - budgetUsed);
  summary.nextCursor = cursor;
  return summary;
}

if (require.main === module) {
  const { Store } = require('./store');
  const { FareEngine } = require('./engine');
  const { seedWatches } = require('./seed');
  const args = process.argv.slice(2);
  const batchArg = args.find((a) => a.startsWith('--batch='));
  (async () => {
    const store = new Store(process.env.DB_PATH || 'fare-alerts.db');
    if (store.counts().watches === 0) {
      console.log(JSON.stringify({ event: 'seed', watches: seedWatches(store) }));
    }
    const engine = new FareEngine(store);
    const summary = await runScan({ store, engine,
      batchSize: batchArg ? Number(batchArg.split('=')[1]) : undefined,
      dryRun: args.includes('--dry-run') ? true : undefined });
    console.log(JSON.stringify({ event: 'scan_complete', ...summary }));
    if (summary.errors.length) process.exitCode = 1;
  })().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { runScan };
