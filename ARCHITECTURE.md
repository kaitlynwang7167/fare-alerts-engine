# Architecture

```
 scanner worker (npm run scan)                 users
   round-robin over watches,                     |  POST /watches
   persisted cursor + monthly                    v
   live-call budget (scan_state)        +----------------------+
        |  cheapest fare per watch      | API (node:http)      |
        +--------------+----------------|  per-IP POST limit   |
                       v                |  structured JSON logs|
 +-------------------------------------------------------------+
 | engine: validate -> fingerprint -> insert fare (UNIQUE)     |
 |         match watches -> alert rule -> insert alert (UNIQUE)|
 |         enqueue notify job                                  |
 +------------------------------+------------------------------+
                                v
                     job queue (retry + backoff + DLQ)
                                v
                     notifiers (webhook / structured log)
```

## Key decisions

**Idempotent ingestion.** Scanners re-scan the same routes many times a
day and retry on failure, so the same fare arrives repeatedly. A SHA-256
fingerprint of (route, dates, airline, stops, price) with a UNIQUE
constraint makes re-ingestion a no-op at the database level — no
in-memory seen-set to lose on restart, and safe under concurrent scanners.

**Alert state is derived, not stored on the watch.** "Last alerted price"
is `MIN(price)` over the watch's alerts. The alert rule
(under threshold AND first-hit OR ≥$25 drop) is a pure function
(`src/alerts.js`), unit-tested independently of storage and transport.

**Notifications off the request path.** Ingestion only enqueues; delivery
retries with exponential backoff and dead-letters after 3 attempts. A
down notifier degrades to delayed alerts, never lost alerts or failed
ingestion.

**Rate limiting at the edge.** A per-provider token bucket protects the
ingestion budget and a per-IP token bucket guards all POST endpoints;
callers get 429 + `Retry-After` instead of silent drops.

**Scanner budget is persisted, not in-memory.** The worker's rotation
cursor and monthly live-call usage live in `scan_state` (SQLite), so
cron restarts and overlapping runs share one budget capped under the
provider's free tier (240 vs SerpApi's 250/month). Calls are counted
before they're made — a failed call may still have consumed quota.
Without an API key the scanner dry-runs on labeled demo fares and
spends no budget. (The `/flight-search` API has its own in-memory
cache + monthly counter; `/metrics` reports both budgets. Unifying
them into `scan_state` is future work.)

**Observability without dependencies.** Every request emits one
structured JSON log line and updates an in-process metrics registry
(per-route/status counts, latency histogram) exposed at `/metrics`
alongside cache hit/miss and budget-remaining figures. Counters reset
on restart — acceptable for the single-instance deploy, and the first
thing to externalize (Prometheus/OTel) if it ever scales out.

**Local/prod parity without a rewrite.** SQLite locally (zero deps),
Postgres DDL in `schema.sql` with identical constraints/indexes
(including `scan_state`); the queue interface mirrors Redis/BullMQ.
Honest status: the Postgres/Redis adapters are **not implemented** —
`DATABASE_URL` is documented as the future swap point and currently
does nothing. Swapping either backing service touches one adapter,
not producers or consumers.

## Scaling notes

- Watches × scan frequency is the load driver: 114 watches scanned
  round-robin at 30 scans/day is trivial; 100k user watches needs scanner
  sharding by route and a shared rate-limit budget per provider.
- `fares` grows append-only; partition by month and expire raw observations
  after aggregating daily minima per route.
- Alert matching is an indexed lookup on (origin, destination, dates);
  fan-out per fare is bounded by watches on that exact route.
