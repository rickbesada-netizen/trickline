-- TrickLine database. Everything lives in its own "tl" schema, which Supabase's public API does not
-- expose: only the TrickLine edge function (connecting directly to Postgres) can read or write it.
CREATE SCHEMA IF NOT EXISTS tl;
REVOKE ALL ON SCHEMA tl FROM anon, authenticated;

CREATE TABLE IF NOT EXISTS tl.users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  company TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','client')),
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  suspended BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS tl.sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES tl.users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS tl.numbers (
  id SERIAL PRIMARY KEY,
  e164 TEXT UNIQUE NOT NULL,
  country TEXT NOT NULL,
  locality TEXT,
  type TEXT NOT NULL DEFAULT 'mobile',
  provider TEXT NOT NULL,
  provider_sid TEXT,
  cost_monthly_cents INTEGER NOT NULL DEFAULT 0,
  price_monthly_cents INTEGER NOT NULL DEFAULT 0,
  client_id INTEGER REFERENCES tl.users(id) ON DELETE SET NULL,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'in_stock' CHECK (status IN ('in_stock','assigned','released')),
  purchased_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  assigned_at TIMESTAMPTZ,
  next_bill_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS tl.messages (
  id SERIAL PRIMARY KEY,
  number_id INTEGER NOT NULL REFERENCES tl.numbers(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  peer TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  provider_sid TEXT UNIQUE,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_thread ON tl.messages(number_id, peer, id);

CREATE TABLE IF NOT EXISTS tl.calls (
  id SERIAL PRIMARY KEY,
  number_id INTEGER NOT NULL REFERENCES tl.numbers(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  peer TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ringing',
  duration_sec INTEGER NOT NULL DEFAULT 0,
  provider_sid TEXT,
  billed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calls_number ON tl.calls(number_id, id);

CREATE TABLE IF NOT EXISTS tl.ledger (
  id SERIAL PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES tl.users(id) ON DELETE CASCADE,
  number_id INTEGER REFERENCES tl.numbers(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rent','sms','call','payment','adjustment')),
  amount_cents INTEGER NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_client ON tl.ledger(client_id, id);

-- Branding and prices (shown to admins).
CREATE TABLE IF NOT EXISTS tl.settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Provider keys and other private config. Never sent to the browser.
CREATE TABLE IF NOT EXISTS tl.config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Failed sign-ins, to slow down password guessing.
CREATE TABLE IF NOT EXISTS tl.login_failures (ip TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS login_failures_ip ON tl.login_failures(ip, at);

INSERT INTO tl.settings(key, value) VALUES
  ('business_name', 'TrickLine'),
  ('currency', 'AUD'),
  ('default_price_monthly_cents', '1500'),
  ('sms_out_cents', '8'),
  ('sms_in_cents', '2'),
  ('call_per_min_cents', '12'),
  ('self_serve', '1'),
  ('allow_signup', '1')
ON CONFLICT (key) DO NOTHING;

-- Extra lock: even if the schema were ever exposed, no API role could read these tables.
ALTER TABLE tl.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE tl.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE tl.numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE tl.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE tl.calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE tl.ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE tl.settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tl.config ENABLE ROW LEVEL SECURITY;
ALTER TABLE tl.login_failures ENABLE ROW LEVEL SECURITY;
