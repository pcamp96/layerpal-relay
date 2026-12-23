-- LayerPal push relay: the full, current schema for a new database.
-- Existing databases: apply the files in migrations/ in order instead.
-- One row per installed app (phone); relay_token is the secret in that phone's webhook URL.
CREATE TABLE IF NOT EXISTS devices (
  relay_token  TEXT PRIMARY KEY,
  device_token TEXT NOT NULL,
  environment  TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  start_token  TEXT,              -- Live Activity push-to-start token (iOS 17.2+)
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_hook_at INTEGER,
  server_url   TEXT,              -- unused since poll_servers (migration 0004)
  poll_key     TEXT,              -- unused since poll_servers (migration 0004)
  last_state   TEXT,              -- hash of the last content-state pushed
  last_push_at INTEGER,
  last_poll_error TEXT,           -- unused since poll_servers (migration 0004)
  start_sent_at INTEGER,          -- epoch seconds of the last push-to-start; NULL once nothing is active
  legacy_server_key TEXT          -- the server that key-less webhooks (/v1/hook/<relay_token>) belong to; NULL = the original one
);

-- The Bambuddy servers the relay polls for each phone. server_key is the app's id
-- for a server; '' is the phone's original single server.
CREATE TABLE IF NOT EXISTS poll_servers (
  relay_token     TEXT NOT NULL REFERENCES devices(relay_token) ON DELETE CASCADE,
  server_key      TEXT NOT NULL,
  server_url      TEXT NOT NULL,    -- the server's Bambuddy address
  poll_key        TEXT NOT NULL,    -- read-only API key, AES-GCM ciphertext (iv:ct, base64)
  last_poll_error TEXT,
  updated_at      INTEGER NOT NULL, -- epoch ms: when the server last answered a poll, or the app last set it up
  PRIMARY KEY (relay_token, server_key)
);

-- Running Live Activities, keyed by printer name (Bambuddy webhooks carry names, not ids).
CREATE TABLE IF NOT EXISTS activities (
  push_token  TEXT PRIMARY KEY,
  relay_token TEXT NOT NULL REFERENCES devices(relay_token) ON DELETE CASCADE,
  printer     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activities_by_printer ON activities (relay_token, printer);

-- Latest known state of each printer's job, per phone and server. Feeds the single
-- "all active prints" Live Activity.
CREATE TABLE IF NOT EXISTS prints (
  relay_token TEXT NOT NULL REFERENCES devices(relay_token) ON DELETE CASCADE,
  server_key  TEXT NOT NULL DEFAULT '', -- the app's id for the printer's server; '' = the original server
  printer     TEXT NOT NULL,
  phase       TEXT NOT NULL,       -- printing | paused | finished | failed | stopped
  progress    INTEGER NOT NULL,
  finish_at   INTEGER NOT NULL,    -- epoch seconds; 0 when unknown
  job         TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,    -- epoch seconds
  layer        INTEGER NOT NULL DEFAULT 0,
  total_layers INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (relay_token, server_key, printer)
);
