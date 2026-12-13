/**
 * Slow down password guessing against the Basic Auth login (GKT-2204, the
 * queerglobal.com half of GKT-1664). Ported from
 * mnyon-grandkru/activism-grandkru-hub `src/login-throttle.js` (PR 38, commit
 * ad3516f). The only behavioural difference: it is on unless
 * LOGIN_THROTTLE is "off", because this middleware only guards staging.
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
 * Storage is anything shaped like a Workers KV namespace:
 *   get(key) -> Promise<string|null>
 *   put(key, value, { expirationTtl }) -> Promise<void>
 * `cacheCounterStore()` adapts the Cache API to that shape, so the limit works
 * with no extra Cloudflare resource. The Cache API counts per data center; a
 * KV binding named LOGIN_THROTTLE_KV, if one is added later, takes over
 * through the same interface and makes the count global.
 */

export const DEFAULT_MAX_FAILURES = 10;
export const DEFAULT_WINDOW_SECONDS = 600;
const MIN_TTL_SECONDS = 60;
const KEY_PREFIX = "login-fail:";

/**
 * @typedef {object} CounterStore
 * @property {(key: string) => Promise<string|null>} get
 * @property {(key: string, value: string, options: { expirationTtl: number }) => Promise<void>} put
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
    if (!store || typeof store.get !== "function" || typeof store.put !== "function") {
      throw new TypeError("store needs get and put");
    }
    if (!Number.isInteger(maxFailures) || maxFailures < 1) {
      throw new RangeError("maxFailures must be a positive integer");
    }
    if (!Number.isInteger(windowSeconds) || windowSeconds < MIN_TTL_SECONDS) {
      throw new RangeError(`windowSeconds must be an integer of at least ${MIN_TTL_SECONDS}`);
    }
    this.store = store;
    this.maxFailures = maxFailures;
    this.windowSeconds = windowSeconds;
    this.now = now;
  }

  #windowStart() {
    const windowMs = this.windowSeconds * 1000;
    return Math.floor(this.now() / windowMs) * windowMs;
  }

  #remaining(start) {
    return Math.ceil((start + this.windowSeconds * 1000 - this.now()) / 1000);
  }

  // An operation can complete after the window encoded in its key expires.
  async #read(client, increment) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const start = this.#windowStart();
      const key = `${KEY_PREFIX}${client}:${start}`;
      const failures = parseCount(await this.store.get(key)) + Number(increment);
      const remaining = this.#remaining(start);
      if (remaining <= 0) continue;
      if (increment) {
        await this.store.put(key, String(failures), {
          expirationTtl: Math.max(MIN_TTL_SECONDS, remaining),
        });
      }
      const wait = this.#remaining(start);
      if (wait <= 0) continue;
      const blocked = failures >= this.maxFailures;
      return { blocked, failures, retryAfterSeconds: blocked ? wait : 0 };
    }
    throw new Error("Counter store did not respond within a login window");
  }

  /** @param {string} client @returns {Promise<ThrottleState>} */
  check(client) {
    return this.#read(client, false);
  }

  /** @param {string} client @returns {Promise<ThrottleState>} */
  recordFailure(client) {
    return this.#read(client, true);
  }
}

/** @param {string|null} value */
function parseCount(value) {
  const n = Number.parseInt(value ?? "", 10);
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

/**
 * Adapt the Workers Cache API to the CounterStore shape.
 * @param {Cache} cache
 * @param {string} [origin] A private origin that never serves real traffic.
 * @returns {CounterStore}
 */
export function cacheCounterStore(cache, origin = "https://login-throttle.invalid") {
  const url = (key) => `${origin}/${encodeURIComponent(key)}`;
  return {
    async get(key) {
      const hit = await cache.match(url(key));
      return hit ? hit.text() : null;
    },
    async put(key, value, { expirationTtl }) {
      await cache.put(
        url(key),
        new Response(value, { headers: { "cache-control": `max-age=${expirationTtl}` } }),
      );
    },
  };
}

/**
 * An in-memory CounterStore that honors expirationTtl. For tests and local use.
 * @param {() => number} [now]
 * @returns {CounterStore & { size: () => number }}
 */
export function memoryCounterStore(now = Date.now) {
  /** @type {Map<string, { value: string, expires: number }>} */
  const map = new Map();
  return {
    async get(key) {
      const entry = map.get(key);
      if (!entry) return null;
      if (entry.expires <= now()) {
        map.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key, value, { expirationTtl }) {
      map.set(key, { value, expires: now() + expirationTtl * 1000 });
    },
    size: () => map.size,
  };
}

/**
 * Build the throttle the middleware uses, or null when it is turned off.
 *
 * On by default; env.LOGIN_THROTTLE = "off" turns it off. env.LOGIN_MAX_FAILURES
 * and env.LOGIN_WINDOW_SECONDS override the defaults.
 *
 * @param {Record<string, unknown>} env
 * @param {{ caches?: { default?: Cache } }} [globals]
 * @returns {LoginThrottle|null}
 */
export function loginThrottleFor(env, globals = globalThis) {
  if (env.LOGIN_THROTTLE === "off") return null;
  const kv = /** @type {CounterStore|undefined} */ (env.LOGIN_THROTTLE_KV);
  const store = kv ?? (globals.caches?.default ? cacheCounterStore(globals.caches.default) : null);
  if (!store) throw new Error("Login counter unavailable");
  return new LoginThrottle({
    store,
    maxFailures: positiveInt(env.LOGIN_MAX_FAILURES, DEFAULT_MAX_FAILURES),
    windowSeconds: Math.max(MIN_TTL_SECONDS, positiveInt(env.LOGIN_WINDOW_SECONDS, DEFAULT_WINDOW_SECONDS)),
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
