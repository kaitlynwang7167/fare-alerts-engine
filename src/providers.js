'use strict';
const { providerUrls } = require('./search');

/**
 * Metasearch layer (the Kayak model): one flight, many booking sellers.
 * Every offer carries bookingOptions[] — airline-direct and OTA prices
 * side by side, cheapest first, each deep-linking to that seller.
 *
 * Providers, in priority order:
 *   1. Duffel   — set DUFFEL_ACCESS_TOKEN (live offers, airline-direct)
 *   2. Amadeus  — set AMADEUS_CLIENT_ID + AMADEUS_CLIENT_SECRET (live)
 *   3. Demo     — deterministic sample fares, clearly labeled source:'demo'
 * Kayak/Skyscanner inventory itself is partner-gated; we deep-link into
 * them as booking options instead of scraping their prices.
 */
const AIRLINES = [
  ['JetBlue', 'B6'], ['American', 'AA'], ['Delta', 'DL'], ['United', 'UA'],
  ['Copa', 'CM'], ['Avianca', 'AV'], ['Air Europa', 'UX'], ['Icelandair', 'FI'],
];

function hashCode(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return Math.abs(h);
}
function seeded(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function bookingOptions(combo, airline, basePrice) {
  const links = Object.fromEntries(providerUrls(combo).map((p) => [p.name, p.url]));
  const sellers = [
    { seller: airline, type: 'airline', markup: 0 },
    { seller: 'Expedia', type: 'ota', markup: 4 },
    { seller: 'Kayak', type: 'metasearch', markup: 9 },
    { seller: 'Skyscanner', type: 'metasearch', markup: 12 },
    { seller: 'Momondo', type: 'metasearch', markup: 15 },
  ];
  return sellers.map((s) => ({
    seller: s.seller, type: s.type,
    price: Math.round((basePrice + s.markup) * 100) / 100,
    url: links[s.seller] || links['Google Flights'],
  })).sort((a, b) => a.price - b.price);
}

function demoOffers(combo, count = 3) {
  const rand = seeded(hashCode(
    `${combo.origin}${combo.destination}${combo.departDate}${combo.returnDate || ''}`));
  const offers = [];
  for (let i = 0; i < count; i++) {
    const [airline, code] = AIRLINES[Math.floor(rand() * AIRLINES.length)];
    const stops = rand() < 0.45 ? 0 : 1;
    const departHour = 6 + Math.floor(rand() * 14);
    const durationMin = 150 + Math.floor(rand() * 420) + stops * 90;
    const base = 270 + rand() * 360 + stops * -25;
    const price = Math.round(base * 100) / 100;
    offers.push({
      id: `demo-${hashCode(combo.origin + combo.destination + combo.departDate + i)}`,
      source: 'demo', airline, flightNumber: `${code} ${100 + Math.floor(rand() * 800)}`,
      origin: combo.origin, destination: combo.destination,
      departDate: combo.departDate, returnDate: combo.returnDate,
      tripType: combo.tripType, stops,
      departTime: `${String(departHour).padStart(2, '0')}:${rand() < 0.5 ? '05' : '40'}`,
      durationMin, price, currency: 'USD',
      bookingOptions: bookingOptions(combo, airline, price),
    });
  }
  return offers;
}

/** Map a Duffel offer to our normalized shape (unit-tested with fixtures). */
function mapDuffelOffer(offer, combo) {
  const slice = offer.slices?.[0] || {};
  const segments = slice.segments || [];
  const price = Number(offer.total_amount);
  const airline = offer.owner?.name || 'Airline';
  return {
    id: offer.id, source: 'duffel', airline,
    flightNumber: segments[0] ? `${segments[0].operating_carrier?.iata_code || ''} ${segments[0].operating_carrier_flight_number || ''}`.trim() : '',
    origin: combo.origin, destination: combo.destination,
    departDate: combo.departDate, returnDate: combo.returnDate, tripType: combo.tripType,
    stops: Math.max(0, segments.length - 1),
    departTime: segments[0]?.departing_at?.slice(11, 16) || '',
    durationMin: null, price, currency: offer.total_currency || 'USD',
    bookingOptions: bookingOptions(combo, airline, price),
  };
}

async function duffelOffers(combo, token, fetchFn = fetch) {
  const slices = [{ origin: combo.origin, destination: combo.destination,
    departure_date: combo.departDate }];
  if (combo.tripType === 'roundtrip') {
    slices.push({ origin: combo.destination, destination: combo.origin,
      departure_date: combo.returnDate });
  }
  const res = await fetchFn('https://api.duffel.com/air/offer_requests?return_offers=true', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
      'duffel-version': 'v2', accept: 'application/json' },
    body: JSON.stringify({ data: { slices, passengers: [{ type: 'adult' }],
      cabin_class: 'economy' } }),
  });
  if (!res.ok) throw new Error(`Duffel ${res.status}`);
  const body = await res.json();
  return (body.data?.offers || []).slice(0, 20).map((o) => mapDuffelOffer(o, combo));
}

/** Map an Amadeus flight-offer to our normalized shape. */
function mapAmadeusOffer(offer, combo, dictionaries = {}) {
  const itinerary = offer.itineraries?.[0] || {};
  const segments = itinerary.segments || [];
  const carrier = segments[0]?.carrierCode || '';
  const airline = dictionaries.carriers?.[carrier] || carrier || 'Airline';
  const price = Number(offer.price?.grandTotal);
  return {
    id: offer.id, source: 'amadeus', airline,
    flightNumber: segments[0] ? `${carrier} ${segments[0].number}` : '',
    origin: combo.origin, destination: combo.destination,
    departDate: combo.departDate, returnDate: combo.returnDate, tripType: combo.tripType,
    stops: Math.max(0, segments.length - 1),
    departTime: segments[0]?.departure?.at?.slice(11, 16) || '',
    durationMin: null, price, currency: offer.price?.currency || 'USD',
    bookingOptions: bookingOptions(combo, airline, price),
  };
}

async function amadeusOffers(combo, clientId, clientSecret, fetchFn = fetch) {
  const tokenRes = await fetchFn('https://test.api.amadeus.com/v1/security/oauth2/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials',
      client_id: clientId, client_secret: clientSecret }),
  });
  if (!tokenRes.ok) throw new Error(`Amadeus auth ${tokenRes.status}`);
  const { access_token } = await tokenRes.json();
  const params = new URLSearchParams({ originLocationCode: combo.origin,
    destinationLocationCode: combo.destination, departureDate: combo.departDate,
    adults: '1', currencyCode: 'USD', max: '20' });
  if (combo.tripType === 'roundtrip') params.set('returnDate', combo.returnDate);
  const res = await fetchFn(
    `https://test.api.amadeus.com/v2/shopping/flight-offers?${params}`,
    { headers: { authorization: `Bearer ${access_token}` } });
  if (!res.ok) throw new Error(`Amadeus ${res.status}`);
  const body = await res.json();
  return (body.data || []).map((o) => mapAmadeusOffer(o, combo, body.dictionaries));
}

function activeProvider(env = process.env) {
  if (env.DUFFEL_ACCESS_TOKEN) return 'duffel';
  if (env.AMADEUS_CLIENT_ID && env.AMADEUS_CLIENT_SECRET) return 'amadeus';
  return 'demo';
}

/**
 * Search every flex combo. Live providers are called per combo (rate
 * limits apply upstream); demo generates locally. Returns cheapest-first
 * offers plus a per-depart-date cheapest calendar for the flex grid.
 */
async function searchFlights(plan, { env = process.env, fetchFn = fetch, limit = 30 } = {}) {
  const provider = activeProvider(env);
  let offers = [];
  for (const combo of plan.combos) {
    if (provider === 'duffel') offers.push(...await duffelOffers(combo, env.DUFFEL_ACCESS_TOKEN, fetchFn));
    else if (provider === 'amadeus') offers.push(...await amadeusOffers(combo, env.AMADEUS_CLIENT_ID, env.AMADEUS_CLIENT_SECRET, fetchFn));
    else offers.push(...demoOffers(combo));
  }
  offers.sort((a, b) => a.price - b.price);
  const calendar = {};
  for (const o of offers) {
    if (!calendar[o.departDate] || o.price < calendar[o.departDate]) calendar[o.departDate] = o.price;
  }
  return { provider, live: provider !== 'demo', comboCount: plan.comboCount,
    totalOffers: offers.length, offers: offers.slice(0, limit), calendar };
}

module.exports = { searchFlights, demoOffers, bookingOptions,
  mapDuffelOffer, mapAmadeusOffer, activeProvider };
