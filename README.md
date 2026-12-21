# Fareloop — Fare Alerts Engine

A backend service that watches flight fares and alerts **only on genuinely
new deals** — not every time a scanner re-sees the same price.

**Alert rule:** price is under the watch threshold **and** either it's the
first under-threshold fare for that route/dates, or it's at least $25 below
the last alerted price. Identical re-scans are deduplicated by fingerprint.

This generalizes a real personal fare watch: JFK round-trips to 19
destinations × 6 sample 7-night trips = **114 watches**, threshold $500,
re-alert only on a $25+ drop.

## Run it

```bash
npm test     # 12 tests: alert rule, dedupe, queue retry/DLQ, rate limit, API
npm run demo # seeds 114 watches, ingests sample fares, shows alert/suppress/dedupe
npm start    # UI + API on :3000  ->  http://localhost:3000
```

No dependencies — Node 22+ built-ins only (`node:http`, `node:sqlite`,
`node:test`). `docker compose up` runs the API plus Postgres/Redis with the
production-shaped schema (`schema.sql`).

## API

| Method | Path        | What it does                                   |
|--------|-------------|------------------------------------------------|
| POST   | `/watches`  | Create a watch (origin, destination, dates, threshold, minDrop) |
| GET    | `/watches`  | List watches                                   |
| POST   | `/fares`    | Ingest a fare observation (rate-limited per provider) |
| GET    | `/alerts`   | Recent alerts                                  |
| GET    | `/cheapest` | Cheapest fare per route/dates                  |
| GET    | `/metrics`  | Counts, duplicates, suppressed, queue stats    |
| GET    | `/health`   | Liveness                                       |
| POST   | `/flight-search` | Metasearch: offers across flex combos with per-seller booking options + cheapest calendar |
| POST   | `/search-plan` | Expand flexible dates (±0-5d, one-way/round-trip) into combos with third-party search links |
| POST   | `/watches/from-search` | Create an alert watch for every combo in a flexible search |

```bash
curl -X POST localhost:3000/watches -H 'content-type: application/json' -d \
  '{"origin":"JFK","destination":"AUA","departDate":"2027-02-09","returnDate":"2027-02-16"}'
curl -X POST localhost:3000/fares -H 'content-type: application/json' -d \
  '{"origin":"JFK","destination":"AUA","departDate":"2027-02-09","returnDate":"2027-02-16","price":306.44,"airline":"JetBlue","stops":0,"provider":"duffel"}'
# -> 201 {"alerts":[{"reason":"first_under_threshold", ...}]}
# Same fare again -> 200 {"duplicate":true,"alerts":[]}
```

## UI

Wanderloop-style pastel UI at `/`: round-trip/one-way toggle, anywhere ->
anywhere airport inputs, ±0-5 day flex sliders on depart and return, and a
threshold. Search is Kayak-style metasearch: flights across every date combo, each
with booking prices from the airline and third-party sellers (Expedia,
Kayak, Skyscanner, Momondo) side by side, a cheapest-per-date calendar,
and nonstop/sort filters. "Create alerts" saves a watch per combo.

Live fares: set `DUFFEL_ACCESS_TOKEN` (Duffel) or
`AMADEUS_CLIENT_ID`/`AMADEUS_CLIENT_SECRET` (Amadeus) and `/flight-search`
returns live offers; without a key it serves clearly-labeled demo fares.
Kayak/Skyscanner inventory is partner-gated, so they appear as booking
options/deep links rather than scraped prices.

## Design

- **Dedupe in the database, not in memory.** `fares.fingerprint UNIQUE` and
  `alerts(watch_id, fingerprint) UNIQUE` make ingestion idempotent even if
  scanners overlap or retry. See `ARCHITECTURE.md`.
- **Notifications are jobs.** Alerts enqueue notify jobs with retry,
  exponential backoff, and a dead-letter list, so a flaky email/push
  provider never loses an alert. The queue interface mirrors Redis/BullMQ.
- **Per-provider rate limiting.** Token bucket on ingestion, so one fare
  provider can't exhaust the budget (429 + `Retry-After`).
- **Provider-agnostic ingestion.** Any scanner (Duffel, Amadeus, a scraper)
  posts normalized fare observations; the engine owns matching and alerting.

## Roadmap

- [ ] Duffel/Amadeus scanner workers on a schedule (round-robin over watches)
- [ ] Postgres store adapter (DDL in `schema.sql`) + Redis queue adapter
- [ ] Email/push notifiers, per-user watches and auth
- [ ] Price-history charts per route; "good deal" scoring vs. historical median
