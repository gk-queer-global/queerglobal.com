// GKT-2204: the login limit in the staging gate. Run with: npm test
// Unit tests are ported from mnyon-grandkru/activism-grandkru-hub
// test/login-throttle.test.js (PR 38); the integration tests drive this
// repo's Pages middleware.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  DEFAULT_MAX_FAILURES,
  LoginThrottle,
  cacheCounterStore,
  clientKey,
  loginThrottleFor,
  memoryCounterStore,
  tooManyLoginAttempts,
} from "../functions/_lib/login-throttle.js";
import { gate, onRequest } from "../functions/_middleware.js";

function clock(start = 1_000_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

describe("LoginThrottle (unit)", () => {
  test("blocks at maxFailures and reports Retry-After to the window end", async () => {
    const c = clock(600_000 * 10 + 100_000); // 100 s into a 600 s window
    const throttle = new LoginThrottle({ store: memoryCounterStore(c.now), maxFailures: 3, windowSeconds: 600, now: c.now });
    assert.deepEqual(await throttle.check("a"), { blocked: false, failures: 0, retryAfterSeconds: 0 });
    await throttle.recordFailure("a");
    await throttle.recordFailure("a");
    const third = await throttle.recordFailure("a");
    assert.equal(third.blocked, true);
    assert.equal(third.retryAfterSeconds, 500);
    assert.equal((await throttle.check("a")).blocked, true);
  });

  test("keeps clients apart", async () => {
    const c = clock();
    const throttle = new LoginThrottle({ store: memoryCounterStore(c.now), maxFailures: 1, now: c.now });
    await throttle.recordFailure("a");
    assert.equal((await throttle.check("a")).blocked, true);
    assert.equal((await throttle.check("b")).blocked, false);
  });

  test("unblocks in the next window", async () => {
    const c = clock();
    const throttle = new LoginThrottle({ store: memoryCounterStore(c.now), maxFailures: 1, windowSeconds: 60, now: c.now });
    await throttle.recordFailure("a");
    c.advance(60_000);
    assert.equal((await throttle.check("a")).blocked, false);
  });

  test("treats a corrupt stored value as zero", async () => {
    for (const bad of ["", "-4", "x", null]) {
      const store = { get: async () => bad, put: async () => {} };
      const throttle = new LoginThrottle({ store, maxFailures: 2 });
      assert.equal((await throttle.check("a")).failures, 0, `value ${JSON.stringify(bad)}`);
      assert.equal((await throttle.recordFailure("a")).failures, 1);
    }
  });

  test("rejects bad options", () => {
    const store = memoryCounterStore();
    assert.throws(() => new LoginThrottle({ store: {} }), TypeError);
    assert.throws(() => new LoginThrottle({ store, maxFailures: 0 }), RangeError);
    assert.throws(() => new LoginThrottle({ store, windowSeconds: 30 }), RangeError);
  });
});

describe("helpers (unit)", () => {
  test("clientKey hashes the IP and never returns it", async () => {
    const key = await clientKey(new Request("https://x.test/", { headers: { "CF-Connecting-IP": "203.0.113.7" } }));
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.ok(!key.includes("203.0.113.7"));
    assert.notEqual(key, await clientKey(new Request("https://x.test/", { headers: { "CF-Connecting-IP": "203.0.113.8" } })));
  });

  test("tooManyLoginAttempts is a 429 with Retry-After and no-store", () => {
    const res = tooManyLoginAttempts(42);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "42");
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  test("loginThrottleFor: off, no store, KV binding, Cache API, overrides", () => {
    assert.equal(loginThrottleFor({ LOGIN_THROTTLE: "off", LOGIN_THROTTLE_KV: memoryCounterStore() }), null);
    // On by default here (staging only), so no store at all is an error, not "off".
    assert.throws(() => loginThrottleFor({}, {}), /Login counter unavailable/);
    const kv = memoryCounterStore();
    const viaKv = loginThrottleFor({ LOGIN_THROTTLE_KV: kv, LOGIN_MAX_FAILURES: "3", LOGIN_WINDOW_SECONDS: "5" }, {});
    assert.equal(viaKv.store, kv);
    assert.equal(viaKv.maxFailures, 3);
    assert.equal(viaKv.windowSeconds, 60, "window is floored at 60 s");
    const viaCache = loginThrottleFor({}, { caches: { default: fakeCache() } });
    assert.equal(viaCache.maxFailures, DEFAULT_MAX_FAILURES);
  });
});

function fakeCache() {
  const map = new Map();
  return {
    async match(url) {
      const hit = map.get(url);
      return hit ? new Response(hit.body, { headers: hit.headers }) : undefined;
    },
    async put(url, res) {
      map.set(url, { body: await res.text(), headers: Object.fromEntries(res.headers) });
    },
    map,
  };
}

describe("cacheCounterStore (integration with a Cache API stand-in)", () => {
  test("round-trips a value with max-age set to the TTL", async () => {
    const cache = fakeCache();
    const store = cacheCounterStore(cache);
    assert.equal(await store.get("k"), null);
    await store.put("k", "3", { expirationTtl: 120 });
    assert.equal(await store.get("k"), "3");
    const [[url, entry]] = cache.map;
    assert.match(url, /^https:\/\/login-throttle\.invalid\//);
    assert.equal(entry.headers["cache-control"], "max-age=120");
  });
});

for (const op of ["check", "recordFailure"]) {
  test(op + " ignores an expired counter after a delayed read", async () => {
    const c = clock(599999);
    const store = {
      async get(key) { c.advance(2); return key.endsWith(":0") ? "3" : null; },
      async put(key) { assert.ok(key.endsWith(":600000")); },
    };
    const throttle = new LoginThrottle({ store, now: c.now, maxFailures: 3, windowSeconds: 600 });
    assert.deepEqual(await throttle[op]("client"), {
      blocked: false, failures: Number(op === "recordFailure"), retryAfterSeconds: 0,
    });
  });
}


describe("Pages middleware login limit (integration)", () => {
  const USER = "qg-user";
  const PASS = "qg-pass-0123456789";
  const env = (kv, extra = {}) => ({ BASIC_AUTH_USER: USER, BASIC_AUTH_PASS: PASS, LOGIN_THROTTLE_KV: kv, LOGIN_MAX_FAILURES: "3", ...extra });
  const req = (ip, user, pass) => new Request("https://queerglobal.staging.test/", {
    headers: { "CF-Connecting-IP": ip, ...(user === undefined ? {} : { Authorization: "Basic " + btoa(`${user}:${pass}`) }) },
  });
  const next = async () => new Response("page", { status: 200 });
  const call = (request, e) => onRequest({ request, env: e, next });

  test("the 3rd wrong password gets 429 with Retry-After, and so does the right one after it", async () => {
    const kv = memoryCounterStore();
    assert.equal((await call(req("198.51.100.1", USER, "nope"), env(kv))).status, 401);
    assert.equal((await call(req("198.51.100.1", USER, "nope"), env(kv))).status, 401);
    const third = await call(req("198.51.100.1", USER, "nope"), env(kv));
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) > 0);
    assert.equal(third.headers.get("cache-control"), "no-store");
    assert.equal((await call(req("198.51.100.1", USER, PASS), env(kv))).status, 429, "right password refused during the lockout");
  });

  test("requests without credentials don't count, and other clients aren't affected", async () => {
    const kv = memoryCounterStore();
    for (let i = 0; i < 5; i++) assert.equal((await call(req("198.51.100.2"), env(kv))).status, 401);
    assert.equal((await call(req("198.51.100.2", USER, PASS), env(kv))).status, 200);
    for (let i = 0; i < 3; i++) await call(req("198.51.100.3", "x", "y"), env(kv));
    assert.equal((await call(req("198.51.100.3", USER, PASS), env(kv))).status, 429);
    assert.equal((await call(req("198.51.100.4", USER, PASS), env(kv))).status, 200);
  });

  test("the right password before the limit passes through with noindex", async () => {
    const kv = memoryCounterStore();
    await call(req("198.51.100.5", USER, "nope"), env(kv));
    const ok = await call(req("198.51.100.5", USER, PASS), env(kv));
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "page");
    assert.equal(ok.headers.get("X-Robots-Tag"), "noindex, nofollow");
  });

  test("LOGIN_THROTTLE=off never touches counter storage", async () => {
    const unexpected = async () => { throw new Error("storage touched"); };
    const e = env({ get: unexpected, put: unexpected }, { LOGIN_THROTTLE: "off" });
    assert.equal((await call(req("198.51.100.6", USER, PASS), e)).status, 200);
    for (let i = 0; i < 5; i++) assert.equal((await call(req("198.51.100.6", "x", "y"), e)).status, 401);
  });

  test("uses the Cache API when there is no KV binding", async () => {
    const cache = fakeCache();
    const e = { BASIC_AUTH_USER: USER, BASIC_AUTH_PASS: PASS, LOGIN_MAX_FAILURES: "2" };
    assert.equal((await gate(req("198.51.100.7", "x", "y"), e, { caches: { default: cache } })).status, 401);
    assert.equal((await gate(req("198.51.100.7", "x", "y"), e, { caches: { default: cache } })).status, 429);
    assert.equal(cache.map.size, 1);
    assert.ok(![...cache.map.keys()][0].includes("198.51.100.7"), "the raw IP is never stored");
  });

  for (const op of ["get", "put"]) {
    test(`a counter ${op} error answers 503, no-store, and never opens the site`, async () => {
      const kv = memoryCounterStore();
      kv[op] = async () => { throw new Error("unavailable"); };
      const r = op === "get" ? req("198.51.100.8", USER, PASS) : req("198.51.100.8", "x", "y");
      const res = await call(r, env(kv));
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("cache-control"), "no-store");
    });
  }

  test("no counter storage at all fails closed", async () => {
    const res = await gate(req("198.51.100.9", USER, PASS), { BASIC_AUTH_USER: USER, BASIC_AUTH_PASS: PASS }, {});
    assert.equal(res.status, 503);
  });
});
