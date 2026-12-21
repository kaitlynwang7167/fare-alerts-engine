'use strict';

/**
 * Flexible-date search planning.
 * tripType: 'roundtrip' | 'oneway'
 * flexDepart / flexReturn: 0..5 days either side of the chosen dates.
 * Each date combo gets deep links into third-party flight sites so the
 * user sees live fares there; the alerts engine separately watches the
 * same combos when a scanner/API feeds fares into POST /fares.
 */
function addDays(iso, days) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function flexDates(iso, flex) {
  const out = [];
  for (let d = -flex; d <= flex; d++) out.push(addDays(iso, d));
  return out;
}

const yymmdd = (iso) => iso.slice(2).replaceAll('-', '');

function providerUrls({ origin, destination, departDate, returnDate, tripType }) {
  const rt = tripType === 'roundtrip';
  const googleQ = rt
    ? `Flights from ${origin} to ${destination} on ${departDate} returning ${returnDate}`
    : `Flights from ${origin} to ${destination} on ${departDate} one way`;
  return [
    { name: 'Google Flights',
      url: `https://www.google.com/travel/flights?q=${encodeURIComponent(googleQ)}` },
    { name: 'Skyscanner',
      url: `https://www.skyscanner.com/transport/flights/${origin.toLowerCase()}/${destination.toLowerCase()}/${yymmdd(departDate)}/${rt ? yymmdd(returnDate) + '/' : ''}` },
    { name: 'Kayak',
      url: `https://www.kayak.com/flights/${origin}-${destination}/${departDate}${rt ? '/' + returnDate : ''}?sort=price_a` },
    { name: 'Expedia',
      url: `https://www.expedia.com/Flights-Search?trip=${rt ? 'roundtrip' : 'oneway'}` +
        `&leg1=from:${origin},to:${destination},departure:${departDate}TANYT` +
        (rt ? `&leg2=from:${destination},to:${origin},departure:${returnDate}TANYT` : '') +
        `&passengers=adults:1&options=cabinclass:economy` },
    { name: 'Momondo',
      url: `https://www.momondo.com/flight-search/${origin}-${destination}/${departDate}${rt ? '/' + returnDate : ''}?sort=price_a` },
  ];
}

function buildSearchPlan(input) {
  const tripType = input.tripType || 'roundtrip';
  if (!['roundtrip', 'oneway'].includes(tripType)) throw new Error('tripType must be roundtrip or oneway');
  const origin = String(input.origin || '').trim().toUpperCase();
  const destination = String(input.destination || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination)) {
    throw new Error('origin and destination must be 3-letter airport codes');
  }
  if (origin === destination) throw new Error('origin and destination must differ');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.departDate || '')) throw new Error('departDate required (YYYY-MM-DD)');
  if (tripType === 'roundtrip' && !/^\d{4}-\d{2}-\d{2}$/.test(input.returnDate || '')) {
    throw new Error('returnDate required for roundtrip');
  }
  const flexDepart = clampFlex(input.flexDepart);
  const flexReturn = tripType === 'roundtrip' ? clampFlex(input.flexReturn) : 0;

  const combos = [];
  for (const departDate of flexDates(input.departDate, flexDepart)) {
    const returns = tripType === 'roundtrip' ? flexDates(input.returnDate, flexReturn) : [null];
    for (const returnDate of returns) {
      if (returnDate && returnDate < departDate) continue;
      const combo = { origin, destination, departDate, returnDate, tripType };
      combo.providers = providerUrls(combo);
      combos.push(combo);
    }
  }
  return { tripType, origin, destination, flexDepart, flexReturn,
    comboCount: combos.length, combos };
}

function clampFlex(v) {
  const n = Number(v ?? 0);
  if (!Number.isInteger(n) || n < 0 || n > 5) throw new Error('flex days must be an integer 0-5');
  return n;
}

module.exports = { buildSearchPlan, providerUrls, flexDates, addDays };
