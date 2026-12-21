'use strict';
/**
 * Seed data: a real watch shape — JFK round-trips, 19 destinations,
 * 6 sample 7-night trips (Feb/Mar 2027) = 114 watches, threshold $500,
 * re-alert only on a $25+ drop. Plus sample observed fares so the
 * alert/dedupe/suppression paths all fire in the demo.
 */
const DESTINATIONS = ['CUN','PVR','SJD','LIS','LHR','CDG','FCO','AMS','MXP','BCN',
  'KEF','ATH','BER','SDQ','CTG','SJO','PTY','GUA','AUA'];
const TRIPS = [
  ['2027-02-09','2027-02-16'], ['2027-02-12','2027-02-19'], ['2027-02-15','2027-02-22'],
  ['2027-03-08','2027-03-15'], ['2027-03-15','2027-03-22'], ['2027-03-22','2027-03-29'],
];

function seedWatches(store) {
  let created = 0;
  for (const destination of DESTINATIONS) {
    for (const [departDate, returnDate] of TRIPS) {
      if (store.addWatch({ origin: 'JFK', destination, departDate, returnDate,
        threshold: 500, minDrop: 25 }).created) created++;
    }
  }
  return created;
}

const SAMPLE_FARES = [
  { origin:'JFK', destination:'AUA', departDate:'2027-02-09', returnDate:'2027-02-16',
    price:306.44, airline:'JetBlue', stops:0, provider:'sample' },
  // identical re-scan -> deduped, no second alert
  { origin:'JFK', destination:'AUA', departDate:'2027-02-09', returnDate:'2027-02-16',
    price:306.44, airline:'JetBlue', stops:0, provider:'sample' },
  // cheaper but only $6.44 below last alert -> suppressed (needs $25)
  { origin:'JFK', destination:'AUA', departDate:'2027-02-09', returnDate:'2027-02-16',
    price:300.00, airline:'JetBlue', stops:0, provider:'sample' },
  // $36.44 below last alert -> re-alerts
  { origin:'JFK', destination:'AUA', departDate:'2027-02-09', returnDate:'2027-02-16',
    price:270.00, airline:'JetBlue', stops:0, provider:'sample' },
  { origin:'JFK', destination:'SDQ', departDate:'2027-02-09', returnDate:'2027-02-16',
    price:369.93, airline:'American', stops:1, provider:'sample' },
  // above threshold -> recorded, never alerts
  { origin:'JFK', destination:'LIS', departDate:'2027-02-09', returnDate:'2027-02-16',
    price:718.59, airline:'Turkish Airlines', stops:1, provider:'sample' },
];

if (require.main === module) {
  const { Store } = require('./store');
  const store = new Store(process.env.DB_PATH || 'fare-alerts.db');
  console.log(`seeded ${seedWatches(store)} watches`);
}

module.exports = { seedWatches, SAMPLE_FARES, DESTINATIONS, TRIPS };
