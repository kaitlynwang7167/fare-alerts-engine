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
npm test     # 19 tests: alert rule, dedupe, queue retry/DLQ, rate limits,
             # scanner rotation/budget, webhook retry, API + metrics
npm run demo # seeds 114 watches, ingests sample fares, shows alert/suppress/dedupe
npm start    # UI + API on :3000  ->  http://localhost:3000
npm run scan # scanner worker: one rotation batch (dry-run without SERPAPI_KEY)
npm run loadtest # zero-dep load test against a local server instance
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
| GET    | `/metrics`  | Counts, duplicates, suppressed, queue stats, HTTP request counts + latency histogram, search-cache hits/misses, live-call budget remaining (search API + scanner) |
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

Live fares: set `SERPAPI_KEY` (SerpApi Google Flights, free tier
250 searches/month — best free option for personal alerts) or
`DUFFEL_ACCESS_TOKEN` (Duffel) and `/flight-search` returns live offers;
without a key it serves clearly-labeled demo fares. (Amadeus
Self-Service was decommissioned July 17, 2026.)
Kayak/Skyscanner inventory is partner-gated, so they appear as booking
options/deep links rather than scraped prices.

Staying free: SerpApi's free tier is 250 searches/month. Fareloop
caches identical combo searches for 6h and caps live provider calls at
240/month by default (`FREE_TIER_MONTHLY_CALLS`), so personal alerts
stay inside the free tier. Note one ±5-day search can be up to 121
combos — cache and cap are what make free work.

## Design

- **Dedupe in the database, not in memory.** `fares.fingerprint UNIQUE` and
  `alerts(watch_id, fingerprint) UNIQUE` make ingestion idempotent even if
  scanners overlap or retry. See `ARCHITECTURE.md`.
- **Notifications are jobs.** Alerts enqueue notify jobs with retry,
  exponential backoff, and a dead-letter list, so a flaky email/push
  provider never loses an alert. The queue interface mirrors Redis/BullMQ.
- **Rate limiting at two layers.** Per-provider token bucket on fare
  ingestion, plus a per-IP token bucket on all POST endpoints
  (429 + `Retry-After` on both).
- **Scanner worker with a persisted budget.** `npm run scan` rotates
  round-robin through all watches (cursor persisted in SQLite), fetches
  the cheapest fare per watch, and ingests it through the engine so the
  alert rules fire. Live calls are capped at `FREE_TIER_MONTHLY_CALLS`
  (default 240/month, under SerpApi's 250 free tier) with usage persisted
  across runs — 114 watches ≈ two full rotations a month. Without
  `SERPAPI_KEY` it dry-runs on clearly-labeled demo fares and consumes
  no budget.
- **Webhook alert delivery.** Set `ALERT_WEBHOOK_URL` and alerts POST as
  JSON to it, retried with exponential backoff via the job queue
  (dead-letter after 3 attempts). Unset = structured JSON log delivery.
- **Observability.** Structured JSON request logs (method, path, status,
  durationMs, ip; `LOG_REQUESTS=0` to silence) and a `/metrics` endpoint
  with per-route request counts, a latency histogram, search-cache
  hit/miss counts, and budget remaining.
- **Provider-agnostic ingestion.** Any scanner (Duffel, Amadeus, a scraper)
  posts normalized fare observations; the engine owns matching and alerting.

## Load test

`npm run loadtest` (zero deps, `scripts/loadtest.js`) spawns a local
server and drives a UI/API-shaped mix (health, metrics, cheapest,
alerts, watches, search-plan, duplicate fare ingestion) at fixed
concurrency. Measured Dec 21, 2026 on a small shared-core VM with the
load client on the same host and structured request logging on, so
treat these as a floor, not a ceiling:

| Run | Concurrency | Req/s | p50 | p95 | Statuses |
|-----|-------------|-------|-----|-----|----------|
| Rate limits raised (server capacity) | 20 | 670 | 10.9 ms | 84.0 ms | 6,711 × 200 |
| Production default limits | 20 | 1,080 | 5.8 ms | 74.4 ms | 7,980 × 200, 2,828 × 429 |

The default-limits run sheds excess POSTs with 429s by design — that's
the per-IP/per-provider limiters protecting the free-tier budget, and
rejected requests are cheaper than served ones, hence the higher
headline req/s.

## Roadmap

- [x] Scanner worker (round-robin over watches, persisted monthly budget)
- [ ] Postgres store adapter — `schema.sql` is current (incl. `scan_state`)
  and `DATABASE_URL` is the planned swap point, but it is **not wired up
  yet**; the app runs on SQLite (`DB_PATH`) today. Redis queue adapter likewise.
- [ ] Email/push notifiers (webhook delivery exists), per-user watches and auth
- [ ] Price-history charts per route; "good deal" scoring vs. historical median

## Deploy

Render free tier blueprint is included (`render.yaml`): connect this repo
in Render, set `SERPAPI_KEY` in the dashboard (never in code), deploy.
Free services sleep when idle, so first load can take ~30s. The monthly
call cap keeps a public URL from burning the free SerpApi quota; without
a key the deploy serves clearly-labeled demo fares.
