# Architecture

```
 scanners (Duffel / Amadeus / scrapers)        users
        |  POST /fares (rate-limited)            |  POST /watches
        v                                        v
 +-------------------------------------------------------------+
 | API (node:http)                                             |
 |   validate -> fingerprint -> insert fare (UNIQUE dedupe)    |
 |   match watches -> alert rule -> insert alert (UNIQUE)      |
 |   enqueue notify job                                        |
 +------------------------------+------------------------------+
                                v
                     job queue (retry + backoff + DLQ)
                                v
                     notifiers (email / push / log)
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
ingestion budget; providers get 429 + `Retry-After` instead of silent drops.

**Local/prod parity without a rewrite.** SQLite locally (zero deps),
Postgres DDL in `schema.sql` with identical constraints/indexes; the queue
interface mirrors Redis/BullMQ. Swapping either backing service touches
one adapter, not producers or consumers.

## Scaling notes

- Watches × scan frequency is the load driver: 114 watches scanned
  round-robin at 30 scans/day is trivial; 100k user watches needs scanner
  sharding by route and a shared rate-limit budget per provider.
- `fares` grows append-only; partition by month and expire raw observations
  after aggregating daily minima per route.
- Alert matching is an indexed lookup on (origin, destination, dates);
  fan-out per fare is bounded by watches on that exact route.
