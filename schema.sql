-- Postgres version of the store schema (src/store.js runs the SQLite equivalent locally).
-- NOTE: the Postgres adapter is not wired up yet — the app runs on SQLite
-- (DB_PATH) today. DATABASE_URL is the planned swap point: implementing it
-- means adding a pg-backed Store with this DDL, not changing callers.
CREATE TABLE watches (
  id          BIGSERIAL PRIMARY KEY,
  origin      CHAR(3) NOT NULL,
  destination CHAR(3) NOT NULL,
  depart_date DATE NOT NULL,
  return_date DATE NOT NULL,
  threshold   NUMERIC(10,2) NOT NULL DEFAULT 500,
  trip_type   TEXT NOT NULL DEFAULT 'roundtrip',
  min_drop    NUMERIC(10,2) NOT NULL DEFAULT 25,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (origin, destination, depart_date, return_date)
);

CREATE TABLE fares (
  id          BIGSERIAL PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,          -- dedupe identical re-scans
  origin      CHAR(3) NOT NULL,
  destination CHAR(3) NOT NULL,
  depart_date DATE NOT NULL,
  return_date DATE NOT NULL,
  price       NUMERIC(10,2) NOT NULL CHECK (price > 0),
  airline     TEXT,
  stops       INT,
  provider    TEXT NOT NULL DEFAULT 'manual',
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_fares_route ON fares (origin, destination, depart_date);

CREATE TABLE alerts (
  id          BIGSERIAL PRIMARY KEY,
  watch_id    BIGINT NOT NULL REFERENCES watches(id),
  fingerprint TEXT NOT NULL,
  price       NUMERIC(10,2) NOT NULL,
  reason      TEXT NOT NULL,                 -- first_under_threshold | price_drop
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (watch_id, fingerprint)             -- one alert per fare per watch
);
CREATE INDEX idx_alerts_watch ON alerts (watch_id, price);

-- Scanner worker state: round-robin cursor + persisted monthly live-call
-- budget (singleton row, id=1). Mirrors scan_state in src/store.js.
CREATE TABLE scan_state (
  id           INT PRIMARY KEY CHECK (id = 1),
  cursor       INT NOT NULL DEFAULT 0,
  budget_month TEXT NOT NULL DEFAULT '',   -- 'YYYY-MM' the budget applies to
  budget_used  INT NOT NULL DEFAULT 0,
  total_scans  BIGINT NOT NULL DEFAULT 0,
  last_run_at  TIMESTAMPTZ
);
INSERT INTO scan_state (id) VALUES (1);
