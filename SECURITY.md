# Security

For pre-merge security review results (frameworks, black-box tests, per-PR verdicts), see [docs/security-review.md](docs/security-review.md).

Report concerns to the repository maintainers through your usual Grand Kru channel.

## Staging login limit (GKT-2204)

The staging password gate (`functions/_middleware.js`) limits failed logins per client. After 10 failed attempts in 10 minutes from one client, every request from it gets `429 Too Many Requests` with `Retry-After` until the window ends, before its password is checked, so a right guess during the lockout doesn't get in. Requests without credentials (a browser's first request, which brings up the login prompt) don't count. Clients are keyed by a SHA-256 hash of `CF-Connecting-IP`; the raw IP is never stored. The code is `functions/_lib/login-throttle.js`, ported from the activism hub.

Settings (Pages environment variables, all optional):

- `LOGIN_THROTTLE=off` turns the limit off. It is on by default.
- `LOGIN_MAX_FAILURES` (default 10) and `LOGIN_WINDOW_SECONDS` (default 600, at least 60).
Counting needs a D1 database bound to the Pages project as `LOGIN_THROTTLE_DB` (both the production and preview environments, since this gate guards both hosts). Each failure is one SQLite upsert that adds one and returns the new count, so simultaneous failures can't overwrite each other. D1 runs every write on one primary database, so every Cloudflare location sees the same count. The middleware creates the `login_failures` table on first use; `migrations/0001_login_failures.sql` holds the same schema. Without the binding, and with the limit on, the gate answers 503 rather than opening the site, so bind the database before deploying this change.

The Cache API and KV were tried first and removed: a Cache API miss reads as zero, so an evicted entry could end a lockout early, and KV is eventually consistent and allows one write per key per second. Neither can add atomically.

If counter storage fails, the gate answers 503 and never opens the site.

Tests: `npm test` (unit and integration) and `node scripts/login-throttle-e2e.mjs` (end to end under `wrangler pages dev`).

Manual check on staging after a deploy: from one network, request the staging home page 10 times with the right user name and a wrong password (in a browser, or with curl's user option), printing only the status code. Expect nine 401s and then 429. Then the right password also gets 429 until the window ends. A different network still gets 401 for a wrong password and 200 for the right one.
