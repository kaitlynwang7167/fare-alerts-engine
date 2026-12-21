-- Postgres version of the store schema (src/store.js runs the SQLite equivalent locally).
CREATE TABLE watches (
  id          BIGSERIAL PRIMARY KEY,
  origin      CHAR(3) NOT NULL,
  destination CHAR(3) NOT NULL,
  depart_date DATE NOT NULL,
  return_date DATE NOT NULL,
  threshold   NUMERIC(10,2) NOT NULL DEFAULT 500,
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
