// SQLite storage using Node's built-in driver (no native modules to compile).
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'trickline.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  company TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','client')),
  verified INTEGER NOT NULL DEFAULT 0,      -- KYC / identity checked by admin
  suspended INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  e164 TEXT UNIQUE NOT NULL,
  country TEXT NOT NULL,
  locality TEXT,
  type TEXT NOT NULL DEFAULT 'mobile',
  provider TEXT NOT NULL,
  provider_sid TEXT,
  cost_monthly_cents INTEGER NOT NULL DEFAULT 0,   -- what you pay the provider
  price_monthly_cents INTEGER NOT NULL DEFAULT 0,  -- what you charge the client
  client_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'in_stock' CHECK (status IN ('in_stock','assigned','released')),
  purchased_at TEXT NOT NULL DEFAULT (datetime('now')),
  assigned_at TEXT,
  next_bill_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number_id INTEGER NOT NULL REFERENCES numbers(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  peer TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  provider_sid TEXT,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(number_id, peer, id);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number_id INTEGER NOT NULL REFERENCES numbers(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  peer TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ringing',
  duration_sec INTEGER NOT NULL DEFAULT 0,
  provider_sid TEXT,
  billed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  number_id INTEGER REFERENCES numbers(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rent','sms','call','payment','adjustment')),
  amount_cents INTEGER NOT NULL,           -- positive = client owes, negative = paid/credit
  description TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Provider keys and other private config. Never sent to the browser.
CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// Migrations for databases created by older versions.
const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('last_login_at')) db.exec('ALTER TABLE users ADD COLUMN last_login_at TEXT');

const DEFAULT_SETTINGS = {
  business_name: 'TrickLine',
  currency: 'AUD',
  default_price_monthly_cents: '1500',
  sms_out_cents: '8',
  sms_in_cents: '2',
  call_per_min_cents: '12',
  self_serve: '1',          // clients can rent numbers themselves (verified clients only)
  allow_signup: '1',        // anyone can create a client account from the sign-in page
};
const insSetting = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)');
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v);

function getSettings() {
  const out = {};
  for (const r of db.prepare('SELECT key,value FROM settings').all()) out[r.key] = r.value;
  return out;
}
function setSetting(key, value) {
  if (!(key in DEFAULT_SETTINGS)) throw new Error('Unknown setting ' + key);
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value));
}

function getConfig() {
  const out = {};
  for (const r of db.prepare('SELECT key,value FROM config').all()) out[r.key] = r.value;
  return out;
}
function setConfig(values) {
  const up = db.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const del = db.prepare('DELETE FROM config WHERE key=?');
  for (const [k, v] of Object.entries(values)) {
    if (v === null || v === undefined || v === '') del.run(k); else up.run(k, String(v));
  }
}

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

module.exports = { db, getSettings, setSetting, getConfig, setConfig, tx };
