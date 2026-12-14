-- Failed Basic Auth logins per client per fixed window (GKT-2204, ported from
-- activism-grandkru-hub migrations/0003_login_failures.sql, GKT-1664).
-- client is a SHA-256 hash of the IP, never the IP itself.
-- The middleware also creates this table on first use
-- (functions/_lib/login-throttle.js, LOGIN_FAILURES_SCHEMA).
-- Keep the two in step; tests/login-throttle.test.mjs checks they match.

CREATE TABLE IF NOT EXISTS login_failures (
  client TEXT NOT NULL,
  window_start_ms INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  PRIMARY KEY (client, window_start_ms)
);

CREATE INDEX IF NOT EXISTS idx_login_failures_expires ON login_failures (expires_at_ms);
