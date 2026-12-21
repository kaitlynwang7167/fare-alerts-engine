'use strict';
const { Store } = require('./store');
const { FareEngine } = require('./engine');
const { seedWatches, SAMPLE_FARES } = require('./seed');

(async () => {
  const store = new Store(':memory:');
  const engine = new FareEngine(store);
  console.log(`seeded ${seedWatches(store)} watches (19 destinations x 6 trips)`);
  for (const fare of SAMPLE_FARES) {
    const r = await engine.ingest(fare);
    console.log(
      `${fare.destination} $${fare.price} -> ` +
      (r.duplicate ? 'duplicate (deduped)' :
        r.alerts.length ? `ALERT ${r.alerts[0].reason}` : 'no alert (suppressed/above threshold)'));
  }
  console.log('stats:', JSON.stringify(engine.stats(), null, 2));
  console.log('cheapest:', store.cheapest(5));
})();
