/**
 * Slow down password guessing against the Basic Auth login (GKT-2204, the
 * queerglobal.com half of GKT-1664). Ported from
 * mnyon-grandkru/activism-grandkru-hub `src/login-throttle.js` (PR 38, commit
 * 2c6c422). Differences: it is on unless LOGIN_THROTTLE is "off", because this
 * middleware only guards staging, and it counts in its own D1 binding,
 * LOGIN_THROTTLE_DB.
 *
 * Lives in functions/_lib/ so Pages bundles it with the middleware; it exports
 * no onRequest handler, so it is never a route.
 *
 * A fixed-window counter of failed login attempts per client. Once a client
 * reaches `maxFailures` inside one window, every request from it gets 429
 * until the window ends, before its credentials are checked, so a correct
 * guess during the lockout doesn't get in either.
 *
 * Clients are keyed by a SHA-256 hash of their IP address, so the raw IP is
 * never stored.
 *
 * Storage is a CounterStore. Its `increment` must add one and return the new
 * count as a single atomic step, so simultaneous failures can never overwrite
 * each other, and it must reject (not resolve) when the write did not happen.
 * `d1CounterStore()` meets that with one SQLite upsert. D1 runs every statement
 * on one primary, so the count is shared by every Cloudflare location. The
 * earlier Cache API and KV stores were removed: a Cache API miss reads as zero
 * (so eviction could clear a lockout), KV is eventually consistent, and neither
 * can add atomically (gktreviewer's review of PR 22).
 */

export const DEFAULT_MAX_FAILURES = 10;
export const DEFAULT_WINDOW_SECONDS = 600;
export const MIN_WINDOW_SECONDS = 60;
export const LOGIN_FAILURES_TABLE = "login_failures";

/**
 * @typedef {object} CounterStore
 * @property {(client: string, windowStart: number) => Promise<number>} read
 *   The failures recorded for this client in the window starting at windowStart (ms).
 * @property {(client: string, windowStart: number, expiresAt: number) => Promise<number>} increment
 *   Atomically add one failure and return the new count. expiresAt (ms) is when the row may be purged.
 */

/**
 * @typedef {object} ThrottleState
 * @property {boolean} blocked
 * @property {number} failures
 * @property {number} retryAfterSeconds 0 when not blocked.
 */

export class LoginThrottle {
  /**
   * @param {object} options
   * @param {CounterStore} options.store
   * @param {number} [options.maxFailures]
   * @param {number} [options.windowSeconds]
   * @param {() => number} [options.now] Milliseconds since the epoch.
   */
  constructor({ store, maxFailures = DEFAULT_MAX_FAILURES, windowSeconds = DEFAULT_WINDOW_SECONDS, now = Date.now }) {
    if (!store || typeof store.read !== "function" || typeof store.increment !== "function") {
      throw new TypeError("store needs read and increment");
    }
    if (!Number.isInteger(maxFailures) || maxFailures < 1) {
      throw new RangeError("maxFailures must be a positive integer");
    }
    if (!Number.isInteger(windowSeconds) || windowSeconds < MIN_WINDOW_SECONDS) {
      throw new RangeError(`windowSeconds must be an integer of at least ${MIN_WINDOW_SECONDS}`);
    }
    this.store = store;
    this.maxFailures = maxFailures;
    this.windowSeconds = windowSeconds;
    this.now = now;
  }

  get #windowMs() {
    return this.windowSeconds * 1000;
  }

  // The window is fixed when the request starts. A slow store answer can't
  // move the count into the next window, because the window is part of the
  // row's key; the answer is only re-read if that window has already ended.
  async #run(client, increment) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const start = Math.floor(this.now() / this.#windowMs) * this.#windowMs;
      const end = start + this.#windowMs;
      const failures = increment
        ? await this.store.increment(client, start, end)
        : await this.store.read(client, start);
      const wait = Math.ceil((end - this.now()) / 1000);
      if (wait <= 0) continue; // the window ended while the store answered
      const count = toCount(failures);
      const blocked = count >= this.maxFailures;
      return { blocked, failures: count, retryAfterSeconds: blocked ? wait : 0 };
    }
    throw new Error("Counter store did not respond within a login window");
  }

  /** @param {string} client @returns {Promise<ThrottleState>} */
  check(client) {
    return this.#run(client, false);
  }

  /** @param {string} client @returns {Promise<ThrottleState>} */
  recordFailure(client) {
    return this.#run(client, true);
  }
}

/** @param {unknown} value */
function toCount(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * A SHA-256 hex digest of the client's IP, from CF-Connecting-IP.
 * Requests without that header share the key "unknown".
 * @param {Request} request
 */
export async function clientKey(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Same schema as migrations/0001_login_failures.sql. */
export const LOGIN_FAILURES_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${LOGIN_FAILURES_TABLE} (
  client TEXT NOT NULL,
  window_start_ms INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  PRIMARY KEY (client, window_start_ms)
)`,
  `CREATE INDEX IF NOT EXISTS idx_${LOGIN_FAILURES_TABLE}_expires ON ${LOGIN_FAILURES_TABLE} (expires_at_ms)`,
];

/** @type {WeakMap<object, Promise<void>>} */
const schemaReady = new WeakMap();

/**
 * Create the table once per database per isolate, so the binding works before
 * anyone runs the migration file by hand. Both statements are idempotent.
 * @param {D1Database} db
 */
function ensureSchema(db) {
  let ready = schemaReady.get(db);
  if (!ready) {
    ready = (async () => {
      for (const sql of LOGIN_FAILURES_SCHEMA) await db.prepare(sql).run();
    })();
    ready.catch(() => schemaReady.delete(db)); // retry on the next request
    schemaReady.set(db, ready);
  }
  return ready;
}

/**
 * A CounterStore on a D1 database (or anything with D1's prepare/bind/first/run).
 * `increment` is one INSERT ... ON CONFLICT DO UPDATE ... RETURNING statement:
 * SQLite applies it as a single write, so no increment can be lost, and D1
 * rejects the promise if the write fails.
 * @param {D1Database} db
 * @returns {CounterStore}
 */
export function d1CounterStore(db) {
  if (!db || typeof db.prepare !== "function") throw new TypeError("d1CounterStore needs a D1 database");
  return {
    async read(client, windowStart) {
      await ensureSchema(db);
      const row = await db
        .prepare(`SELECT failures FROM ${LOGIN_FAILURES_TABLE} WHERE client = ? AND window_start_ms = ?`)
        .bind(client, windowStart)
        .first();
      return row ? Number(row.failures) : 0;
    },
    async increment(client, windowStart, expiresAt) {
      await ensureSchema(db);
      // Keep the table small: rows whose window has ended are no longer read.
      await db.prepare(`DELETE FROM ${LOGIN_FAILURES_TABLE} WHERE expires_at_ms <= ?`).bind(windowStart).run();
      const row = await db
        .prepare(
          `INSERT INTO ${LOGIN_FAILURES_TABLE} (client, window_start_ms, failures, expires_at_ms)
           VALUES (?, ?, 1, ?)
           ON CONFLICT (client, window_start_ms) DO UPDATE SET failures = failures + 1
           RETURNING failures`,
        )
        .bind(client, windowStart, expiresAt)
        .first();
      if (!row || !Number.isInteger(Number(row.failures))) {
        throw new Error("Login counter write was not confirmed");
      }
      return Number(row.failures);
    },
  };
}

/**
 * Build the throttle the middleware uses, or null when it is turned off.
 *
 * On unless env.LOGIN_THROTTLE is "off". It counts in env.LOGIN_THROTTLE_DB (a
 * D1 binding); when that binding is missing it throws, and the middleware
 * answers 503 instead of opening the site. env.LOGIN_MAX_FAILURES and
 * env.LOGIN_WINDOW_SECONDS override the defaults.
 *
 * @param {Record<string, unknown>} env
 * @returns {LoginThrottle|null}
 */
export function loginThrottleFor(env) {
  if (env.LOGIN_THROTTLE === "off") return null;
  if (!env.LOGIN_THROTTLE_DB) throw new Error("Login counter unavailable: LOGIN_THROTTLE_DB is not bound");
  return new LoginThrottle({
    store: d1CounterStore(/** @type {D1Database} */ (env.LOGIN_THROTTLE_DB)),
    maxFailures: positiveInt(env.LOGIN_MAX_FAILURES, DEFAULT_MAX_FAILURES),
    windowSeconds: Math.max(MIN_WINDOW_SECONDS, positiveInt(env.LOGIN_WINDOW_SECONDS, DEFAULT_WINDOW_SECONDS)),
  });
}

/** @param {unknown} value @param {number} fallback */
function positiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * The 429 answer for a locked-out client.
 * @param {number} retryAfterSeconds
 */
export function tooManyLoginAttempts(retryAfterSeconds) {
  return new Response("Too many failed login attempts. Try again later.", {
    status: 429,
    headers: {
      "retry-after": String(retryAfterSeconds),
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
