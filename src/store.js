'use strict';
const { DatabaseSync } = require('node:sqlite');

/**
 * SQLite-backed store for local/dev. schema.sql carries the equivalent
 * Postgres DDL; every query here is plain SQL that ports directly.
 * Uniqueness constraints do the dedupe work:
 *   fares.fingerprint UNIQUE      -> identical re-scans are ignored
 *   alerts(watch_id, fingerprint) -> one alert per fare per watch
 */
class Store {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS watches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        origin TEXT NOT NULL, destination TEXT NOT NULL,
        depart_date TEXT NOT NULL, return_date TEXT NOT NULL,
        threshold REAL NOT NULL DEFAULT 500,
        trip_type TEXT NOT NULL DEFAULT 'roundtrip',
        min_drop REAL NOT NULL DEFAULT 25,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(origin, destination, depart_date, return_date)
      );
      CREATE TABLE IF NOT EXISTS fares (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fingerprint TEXT NOT NULL UNIQUE,
        origin TEXT NOT NULL, destination TEXT NOT NULL,
        depart_date TEXT NOT NULL, return_date TEXT NOT NULL,
        price REAL NOT NULL, airline TEXT, stops INTEGER,
        provider TEXT NOT NULL DEFAULT 'manual',
        observed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        watch_id INTEGER NOT NULL REFERENCES watches(id),
        fingerprint TEXT NOT NULL,
        price REAL NOT NULL, reason TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(watch_id, fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_fares_route
        ON fares(origin, destination, depart_date);
      CREATE INDEX IF NOT EXISTS idx_alerts_watch ON alerts(watch_id, price);
      CREATE TABLE IF NOT EXISTS scan_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cursor INTEGER NOT NULL DEFAULT 0,
        budget_month TEXT NOT NULL DEFAULT '',
        budget_used INTEGER NOT NULL DEFAULT 0,
        total_scans INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT
      );
      INSERT OR IGNORE INTO scan_state (id) VALUES (1);
    `);
  }

  addWatch(w) {
    const r = this.db.prepare(
      `INSERT OR IGNORE INTO watches (origin,destination,depart_date,return_date,threshold,min_drop,trip_type)
       VALUES (?,?,?,?,?,?,?)`).run(w.origin, w.destination, w.departDate, w.returnDate,
      w.threshold ?? 500, w.minDrop ?? 25, w.tripType ?? 'roundtrip');
    return { id: Number(r.lastInsertRowid), created: r.changes > 0 };
  }

  listWatches() { return this.db.prepare('SELECT * FROM watches ORDER BY id').all(); }

  matchingWatches(f) {
    return this.db.prepare(
      `SELECT * FROM watches WHERE origin=? AND destination=?
       AND depart_date=? AND return_date=?`)
      .all(f.origin, f.destination, f.departDate, f.returnDate);
  }

  /** Returns true if inserted, false if this exact fare was already seen. */
  insertFare(f, fingerprint) {
    const r = this.db.prepare(
      `INSERT OR IGNORE INTO fares
       (fingerprint,origin,destination,depart_date,return_date,price,airline,stops,provider)
       VALUES (?,?,?,?,?,?,?,?,?)`).run(fingerprint, f.origin, f.destination,
      f.departDate, f.returnDate, f.price, f.airline ?? null, f.stops ?? null,
      f.provider ?? 'manual');
    return r.changes > 0;
  }

  lastAlertedPrice(watchId) {
    const row = this.db.prepare(
      'SELECT MIN(price) AS p FROM alerts WHERE watch_id=?').get(watchId);
    return row && row.p !== null ? row.p : null;
  }

  insertAlert(watchId, fingerprint, price, reason) {
    const r = this.db.prepare(
      'INSERT OR IGNORE INTO alerts (watch_id,fingerprint,price,reason) VALUES (?,?,?,?)')
      .run(watchId, fingerprint, price, reason);
    return r.changes > 0;
  }

  listAlerts(limit = 50) {
    return this.db.prepare(
      `SELECT a.*, w.origin, w.destination, w.depart_date, w.return_date
       FROM alerts a JOIN watches w ON w.id=a.watch_id
       ORDER BY a.id DESC LIMIT ?`).all(limit);
  }

  cheapest(limit = 20) {
    return this.db.prepare(
      `SELECT origin,destination,depart_date,return_date,MIN(price) AS price,airline,stops
       FROM fares GROUP BY origin,destination,depart_date,return_date
       ORDER BY price ASC LIMIT ?`).all(limit);
  }

  /** Scanner rotation + monthly live-call budget, persisted across runs. */
  getScanState() {
    return this.db.prepare('SELECT * FROM scan_state WHERE id=1').get();
  }

  saveScanState({ cursor, budgetMonth, budgetUsed, totalScans, lastRunAt }) {
    this.db.prepare(
      `UPDATE scan_state SET cursor=?, budget_month=?, budget_used=?,
       total_scans=?, last_run_at=? WHERE id=1`)
      .run(cursor, budgetMonth, budgetUsed, totalScans, lastRunAt);
  }

  counts() {
    const one = (sql) => this.db.prepare(sql).get().n;
    return {
      watches: one('SELECT COUNT(*) n FROM watches'),
      fares: one('SELECT COUNT(*) n FROM fares'),
      alerts: one('SELECT COUNT(*) n FROM alerts'),
    };
  }
}

module.exports = { Store };
