# Security

For pre-merge security review results (frameworks, black-box tests, per-PR verdicts), see [docs/security-review.md](docs/security-review.md).

Report concerns to the repository maintainers through your usual Grand Kru channel.

## Staging login limit (GKT-2204)

The staging password gate (`functions/_middleware.js`) limits failed logins per client. After 10 failed attempts in 10 minutes from one client, every request from it gets `429 Too Many Requests` with `Retry-After` until the window ends, before its password is checked, so a right guess during the lockout doesn't get in. Requests without credentials (a browser's first request, which brings up the login prompt) don't count. Clients are keyed by a SHA-256 hash of `CF-Connecting-IP`; the raw IP is never stored. The code is `functions/_lib/login-throttle.js`, ported from the activism hub.

Settings (Pages environment variables, all optional):

- `LOGIN_THROTTLE=off` turns the limit off. It is on by default.
- `LOGIN_MAX_FAILURES` (default 10) and `LOGIN_WINDOW_SECONDS` (default 600, at least 60).
- A KV namespace bound as `LOGIN_THROTTLE_KV` makes the count global. Without it the count lives in the Cache API, which counts per Cloudflare data center.

If counter storage fails, the gate answers 503 and never opens the site.

Tests: `npm test` (unit and integration) and `node scripts/login-throttle-e2e.mjs` (end to end under `wrangler pages dev`).

Manual check on staging after a deploy: from one network, request the staging home page 10 times with the right user name and a wrong password (in a browser, or with curl's user option), printing only the status code. Expect nine 401s and then 429. Then the right password also gets 429 until the window ends. A different network still gets 401 for a wrong password and 200 for the right one.
