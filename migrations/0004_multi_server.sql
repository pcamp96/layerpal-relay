-- More than one Bambuddy server per phone (2026-12-18). Each server the relay
-- polls for a phone gets a row in poll_servers, and prints are kept per server.
-- server_key '' is the phone's original single server. devices.server_url,
-- devices.poll_key and devices.last_poll_error are no longer used.
CREATE TABLE poll_servers (
  relay_token     TEXT NOT NULL REFERENCES devices(relay_token) ON DELETE CASCADE,
  server_key      TEXT NOT NULL,    -- the app's id for the server; '' = the original single server
  server_url      TEXT NOT NULL,    -- the server's Bambuddy address
  poll_key        TEXT NOT NULL,    -- read-only API key, AES-GCM ciphertext (iv:ct, base64)
  last_poll_error TEXT,
  updated_at      INTEGER NOT NULL, -- epoch ms: when the server last answered a poll, or the app last set it up
  PRIMARY KEY (relay_token, server_key)
);
INSERT INTO poll_servers (relay_token, server_key, server_url, poll_key, last_poll_error, updated_at)
  SELECT relay_token, '', server_url, poll_key, last_poll_error, updated_at
  FROM devices WHERE server_url IS NOT NULL AND poll_key IS NOT NULL;

-- An upgraded phone's webhook stays at the key-less URL in the Bambuddy it was set up
-- in; once the app gives that server a key, the key-less URL's events belong to it.
ALTER TABLE devices ADD COLUMN legacy_server_key TEXT; -- NULL = the original server

-- SQLite can't change a primary key in place, so prints is rebuilt with server_key in it.
CREATE TABLE prints_new (
  relay_token  TEXT NOT NULL REFERENCES devices(relay_token) ON DELETE CASCADE,
  server_key   TEXT NOT NULL DEFAULT '',
  printer      TEXT NOT NULL,
  phase        TEXT NOT NULL,
  progress     INTEGER NOT NULL,
  finish_at    INTEGER NOT NULL,
  job          TEXT NOT NULL,
  updated_at   INTEGER NOT NULL,
  layer        INTEGER NOT NULL DEFAULT 0,
  total_layers INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (relay_token, server_key, printer)
);
INSERT INTO prints_new (relay_token, server_key, printer, phase, progress, finish_at, job, updated_at, layer, total_layers)
  SELECT relay_token, '', printer, phase, progress, finish_at, job, updated_at, layer, total_layers
  FROM prints WHERE relay_token IN (SELECT relay_token FROM devices);
DROP TABLE prints;
ALTER TABLE prints_new RENAME TO prints;
