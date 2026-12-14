// GKT-2204: the login limit in the staging gate. Run with: npm test
// Unit and D1 tests are ported from mnyon-grandkru/activism-grandkru-hub
// test/login-throttle.test.js (PR 38, 2c6c422) onto Node's built-in SQLite;
// the integration tests drive this repo's Pages middleware.
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";

import {
  DEFAULT_MAX_FAILURES,
  LOGIN_FAILURES_SCHEMA,
  LoginThrottle,
  clientKey,
  d1CounterStore,
  loginThrottleFor,
  tooManyLoginAttempts,
} from "../functions/_lib/login-throttle.js";
import { gate, onRequest } from "../functions/_middleware.js";
import { createMemoryD1 } from "./helpers/memory-d1.mjs";

function clock(start = 1_000_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

/** A real SQLite database behind D1's interface. */
const memoryStore = () => d1CounterStore(createMemoryD1());

/**
 * Wrap a D1 database so every statement waits a macrotask before and after it
 * runs. Concurrent callers then interleave between statements, the way
 * simultaneous requests do against hosted D1.
 */
function interleavingD1(db) {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      const wrap = (bound) => ({
        async first() { await tick(); const r = await bound.first(); await tick(); return r; },
        async run() { await tick(); const r = await bound.run(); await tick(); return r; },
      });
      return { ...wrap(stmt), bind: (...v) => wrap(stmt.bind(...v)) };
    },
  };
}

/** A read-then-write store like the one PR 22 used before this change, for the regression test. */
function readThenWriteStore(db) {
  const inner = d1CounterStore(db);
  return {
    read: inner.read,
    async increment(client, start, end) {
      const n = await inner.read(client, start);
      await db.prepare("INSERT OR REPLACE INTO login_failures (client, window_start_ms, failures, expires_at_ms) VALUES (?, ?, ?, ?)")
        .bind(client, start, n + 1, end).run();
      return n + 1;
    },
  };
}

describe("LoginThrottle (unit)", () => {
  test("blocks at maxFailures and reports Retry-After to the window end", async () => {
    const c = clock(600_000 * 10 + 100_000); // 100 s into a 600 s window
    const throttle = new LoginThrottle({ store: memoryStore(), maxFailures: 3, windowSeconds: 600, now: c.now });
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
    const throttle = new LoginThrottle({ store: memoryStore(), maxFailures: 1, now: c.now });
    await throttle.recordFailure("a");
    assert.equal((await throttle.check("a")).blocked, true);
    assert.equal((await throttle.check("b")).blocked, false);
  });

  test("unblocks in the next window", async () => {
    const c = clock();
    const throttle = new LoginThrottle({ store: memoryStore(), maxFailures: 1, windowSeconds: 60, now: c.now });
    await throttle.recordFailure("a");
    c.advance(60_000);
    assert.equal((await throttle.check("a")).blocked, false);
  });

  test("treats a corrupt count from the store as zero", async () => {
    for (const bad of [null, undefined, -4, 1.5, "x"]) {
      const store = { read: async () => bad, increment: async () => bad };
      const throttle = new LoginThrottle({ store, maxFailures: 2 });
      assert.equal((await throttle.check("a")).failures, 0, `value ${String(bad)}`);
    }
  });

  test("rejects bad options", () => {
    const store = memoryStore();
    assert.throws(() => new LoginThrottle({ store: {} }), TypeError);
    assert.throws(() => new LoginThrottle({ store: { get() {}, put() {} } }), TypeError, "old KV-shaped stores are refused");
    assert.throws(() => new LoginThrottle({ store, maxFailures: 0 }), RangeError);
    assert.throws(() => new LoginThrottle({ store, windowSeconds: 30 }), RangeError);
  });

  for (const op of ["check", "recordFailure"]) {
    test(op + " re-reads when the window ends while the store answers", async () => {
      const c = clock(599_999);
      const seen = [];
      const answer = async (client, start) => { seen.push(start); if (start === 0) c.advance(2); return start === 0 ? 3 : 1; };
      const store = { read: answer, increment: answer };
      const throttle = new LoginThrottle({ store, now: c.now, maxFailures: 3, windowSeconds: 600 });
      assert.deepEqual(await throttle[op]("client"), { blocked: false, failures: 1, retryAfterSeconds: 0 });
      assert.deepEqual(seen, [0, 600_000], "the late answer for the old window is not used");
    });
  }
});

describe("d1CounterStore (integration with real SQLite)", () => {
  test("concurrent failures are all counted, and the limit is reached on time", async () => {
    const db = interleavingD1(createMemoryD1());
    const c = clock(600_000 * 5);
    const throttle = new LoginThrottle({ store: d1CounterStore(db), maxFailures: 10, now: c.now });
    const results = await Promise.all(Array.from({ length: 25 }, () => throttle.recordFailure("same-client")));
    const counts = results.map((r) => r.failures).sort((a, b) => a - b);
    assert.deepEqual(counts, Array.from({ length: 25 }, (_, i) => i + 1), "every increment returns a distinct count");
    assert.equal(results.filter((r) => r.blocked).length, 16, "failures 10 to 25 are blocked");
    assert.equal((await throttle.check("same-client")).failures, 25);
  });

  test("regression: the old read-then-write store loses concurrent increments", async () => {
    const raw = createMemoryD1();
    await d1CounterStore(raw).read("warm", 0); // create the table
    const c = clock(600_000 * 5);
    const throttle = new LoginThrottle({ store: readThenWriteStore(interleavingD1(raw)), maxFailures: 10, now: c.now });
    await Promise.all(Array.from({ length: 25 }, () => throttle.recordFailure("same-client")));
    const stored = (await throttle.check("same-client")).failures;
    assert.ok(stored < 25, `expected lost increments with read-then-write, got ${stored}`);
  });

  test("purges rows whose window has ended", async () => {
    const db = createMemoryD1();
    const store = d1CounterStore(db);
    await store.increment("a", 0, 600_000);
    await store.increment("b", 600_000, 1_200_000);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM login_failures").get().n, 1, "the row for window 0 is gone");
    assert.equal(await store.read("b", 600_000), 1);
  });

  test("a write that returns no row is an error, not a silent success", async () => {
    const db = createMemoryD1();
    const store = d1CounterStore({
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (!sql.includes("RETURNING")) return stmt;
        const none = { first: async () => null, run: async () => ({}) };
        return { ...none, bind: () => none };
      },
    });
    await assert.rejects(store.increment("a", 0, 600_000), /not confirmed/);
  });

  test("the middleware's schema matches migrations/0001_login_failures.sql", () => {
    const fromMigration = new DatabaseSync(":memory:");
    fromMigration.exec(fs.readFileSync(new URL("../migrations/0001_login_failures.sql", import.meta.url), "utf8"));
    const fromCode = new DatabaseSync(":memory:");
    for (const sql of LOGIN_FAILURES_SCHEMA) fromCode.exec(sql);
    const describe = (db) => db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name LIKE '%login_failures%' ORDER BY name").all()
      .concat(db.prepare("PRAGMA table_info(login_failures)").all()).map((row) => ({ ...row }));
    assert.deepEqual(describe(fromCode), describe(fromMigration));
  });

  test("rejects a missing database", () => {
    assert.throws(() => d1CounterStore(undefined), TypeError);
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

  test("loginThrottleFor: off, missing D1 binding, D1, overrides", () => {
    assert.equal(loginThrottleFor({ LOGIN_THROTTLE: "off" }), null);
    // On by default here (staging only), so a missing binding is an error, not "off".
    assert.throws(() => loginThrottleFor({}), /LOGIN_THROTTLE_DB is not bound/);
    // The old stores are not accepted any more, even if still bound.
    assert.throws(() => loginThrottleFor({ LOGIN_THROTTLE_KV: { get() {}, put() {} } }), /LOGIN_THROTTLE_DB is not bound/);
    const viaD1 = loginThrottleFor({ LOGIN_THROTTLE_DB: createMemoryD1(), LOGIN_MAX_FAILURES: "3", LOGIN_WINDOW_SECONDS: "5" });
    assert.equal(viaD1.maxFailures, 3);
    assert.equal(viaD1.windowSeconds, 60, "window is floored at 60 s");
    assert.equal(loginThrottleFor({ LOGIN_THROTTLE_DB: createMemoryD1() }).maxFailures, DEFAULT_MAX_FAILURES);
  });
});

describe("Pages middleware login limit (integration)", () => {
  const USER = "qg-user";
  const PASS = "qg-pass-0123456789";
  const env = (db, extra = {}) => ({ BASIC_AUTH_USER: USER, BASIC_AUTH_PASS: PASS, LOGIN_THROTTLE_DB: db, LOGIN_MAX_FAILURES: "3", ...extra });
  const req = (ip, user, pass) => new Request("https://queerglobal.staging.test/", {
    headers: { "CF-Connecting-IP": ip, ...(user === undefined ? {} : { Authorization: "Basic " + btoa(`${user}:${pass}`) }) },
  });
  const next = async () => new Response("page", { status: 200 });
  const call = (request, e) => onRequest({ request, env: e, next });

  test("the 3rd wrong password gets 429 with Retry-After, and so does the right one after it", async () => {
    const kv = createMemoryD1();
    assert.equal((await call(req("198.51.100.1", USER, "nope"), env(kv))).status, 401);
    assert.equal((await call(req("198.51.100.1", USER, "nope"), env(kv))).status, 401);
    const third = await call(req("198.51.100.1", USER, "nope"), env(kv));
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) > 0);
    assert.equal(third.headers.get("cache-control"), "no-store");
    assert.equal((await call(req("198.51.100.1", USER, PASS), env(kv))).status, 429, "right password refused during the lockout");
  });

  test("requests without credentials don't count, and other clients aren't affected", async () => {
    const kv = createMemoryD1();
    for (let i = 0; i < 5; i++) assert.equal((await call(req("198.51.100.2"), env(kv))).status, 401);
    assert.equal((await call(req("198.51.100.2", USER, PASS), env(kv))).status, 200);
    for (let i = 0; i < 3; i++) await call(req("198.51.100.3", "x", "y"), env(kv));
    assert.equal((await call(req("198.51.100.3", USER, PASS), env(kv))).status, 429);
    assert.equal((await call(req("198.51.100.4", USER, PASS), env(kv))).status, 200);
  });

  test("the right password before the limit passes through with noindex", async () => {
    const kv = createMemoryD1();
    await call(req("198.51.100.5", USER, "nope"), env(kv));
    const ok = await call(req("198.51.100.5", USER, PASS), env(kv));
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "page");
    assert.equal(ok.headers.get("X-Robots-Tag"), "noindex, nofollow");
  });

  test("LOGIN_THROTTLE=off never touches counter storage", async () => {
    const unexpected = { prepare() { throw new Error("storage touched"); } };
    const e = env(unexpected, { LOGIN_THROTTLE: "off" });
    assert.equal((await call(req("198.51.100.6", USER, PASS), e)).status, 200);
    for (let i = 0; i < 5; i++) assert.equal((await call(req("198.51.100.6", "x", "y"), e)).status, 401);
  });

  test("simultaneous wrong passwords from one client all count", async () => {
    const db = createMemoryD1();
    const e = env(interleavingD1(db), { LOGIN_MAX_FAILURES: "5" });
    const results = await Promise.all(Array.from({ length: 12 }, () => call(req("198.51.100.10", "x", "y"), e)));
    const statuses = results.map((r) => r.status).sort();
    assert.equal(statuses.filter((s) => s === 401).length, 4, "only the first 4 failures get 401");
    assert.equal(statuses.filter((s) => s === 429).length, 8);
    assert.equal(db.sqlite.prepare("SELECT failures FROM login_failures").get().failures, 12, "every failure was stored");
  });

  test("the raw IP is never stored", async () => {
    const db = createMemoryD1();
    await call(req("198.51.100.7", "x", "y"), env(db));
    const rows = db.sqlite.prepare("SELECT client FROM login_failures").all();
    assert.equal(rows.length, 1);
    assert.match(rows[0].client, /^[0-9a-f]{64}$/);
  });

  for (const op of ["read", "write"]) {
    test(`a counter ${op} error answers 503, no-store, and never opens the site`, async () => {
      const db = createMemoryD1();
      const failing = {
        prepare(sql) {
          const isWrite = /^\s*(INSERT|DELETE)/i.test(sql);
          if ((op === "write") === isWrite && !/^\s*CREATE/i.test(sql)) throw new Error("unavailable");
          return db.prepare(sql);
        },
      };
      const r = op === "read" ? req("198.51.100.8", USER, PASS) : req("198.51.100.8", "x", "y");
      const res = await call(r, env(failing));
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("cache-control"), "no-store");
    });
  }

  test("no counter storage at all fails closed", async () => {
    const res = await gate(req("198.51.100.9", USER, PASS), { BASIC_AUTH_USER: USER, BASIC_AUTH_PASS: PASS });
    assert.equal(res.status, 503);
  });
});
