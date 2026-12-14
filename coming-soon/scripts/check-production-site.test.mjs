import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { computeSiteRevision } from "./lib/site-revision.mjs";
import { mkdtempTracked } from "./test-helpers/test-temp.mjs";

import {
  EXPECTED_COMING_SOON_TITLE,
  EXPECTED_HTTP_STATUS,
  checkComingSoonProduction,
  checkComingSoonProductionWithRetries,
  htmlContainsTitle,
  parseCheckArgs,
  parseRetryConfigFromEnv,
  runComingSoonCheck,
} from "./check-production-site.mjs";

describe("htmlContainsTitle", () => {
  it("matches the coming-soon document title", () => {
    const html = "<html><head><title>Queer Global: coming soon</title></head></html>";
    assert.equal(htmlContainsTitle(html), true);
  });
});

describe("checkComingSoonProduction", () => {
  it("passes on HTTP 200 with expected title", async () => {
    const fetchImpl = async () => ({
      status: 200,
      text: async () => `<title>${EXPECTED_COMING_SOON_TITLE}</title>`,
    });
    const result = await checkComingSoonProduction("https://example.test", { fetchImpl });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.status, EXPECTED_HTTP_STATUS);
    }
  });

  it("fails when status is not 200", async () => {
    const fetchImpl = async () => ({
      status: 503,
      text: async () => "<title>down</title>",
    });
    const result = await checkComingSoonProduction("https://example.test", { fetchImpl });
    assert.equal(result.ok, false);
  });

  it("fails when title is missing", async () => {
    const fetchImpl = async () => ({
      status: 200,
      text: async () => "<title>Other</title>",
    });
    const result = await checkComingSoonProduction("https://example.test", { fetchImpl });
    assert.equal(result.ok, false);
  });
});

describe("parseRetryConfigFromEnv", () => {
  it("uses defaults when env vars are unset", () => {
    const config = parseRetryConfigFromEnv({});
    assert.equal(config.maxTotalMs, 300_000);
    assert.equal(config.initialDelayMs, 5_000);
  });
});

describe("checkComingSoonProductionWithRetries", () => {
  it("retries until the site responds successfully", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls < 3) {
        return {
          status: 525,
          text: async () => "<title>SSL handshake failed</title>",
        };
      }
      return {
        status: 200,
        text: async () => `<title>${EXPECTED_COMING_SOON_TITLE}</title>`,
      };
    };

    const logEntries = [];
    const sleeps = [];
    let now = 0;
    const result = await checkComingSoonProductionWithRetries("https://example.test", {
      fetchImpl,
      maxTotalMs: 60_000,
      initialDelayMs: 1_000,
      maxDelayMs: 5_000,
      backoffMultiplier: 2,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      nowFn: () => now,
      logFn: (entry) => logEntries.push(entry),
    });

    assert.equal(result.ok, true);
    assert.equal(calls, 3);
    assert.equal(sleeps.length, 2);
    assert.ok(logEntries.some((e) => e.event === "production_smoke_check_attempt"));
    assert.ok(logEntries.some((e) => e.event === "production_smoke_check_backoff"));
  });

  it("stops after the retry budget is exhausted", async () => {
    const fetchImpl = async () => ({
      status: 503,
      text: async () => "<title>down</title>",
    });
    const logEntries = [];
    let now = 0;

    const result = await checkComingSoonProductionWithRetries("https://example.test", {
      fetchImpl,
      maxTotalMs: 2_500,
      initialDelayMs: 1_000,
      maxDelayMs: 1_000,
      backoffMultiplier: 1,
      sleepFn: async (ms) => {
        now += ms;
      },
      nowFn: () => now,
      logFn: (entry) => logEntries.push(entry),
    });

    assert.equal(result.ok, false);
    assert.ok(logEntries.some((e) => e.event === "production_smoke_check_exhausted"));
  });
});

describe("checkComingSoonProduction host, redirect and revision (GKT-2188 review)", () => {
  const URL_ = "https://queerglobal.grandkru.com";
  const page = (revision) =>
    `<html><head><title>${EXPECTED_COMING_SOON_TITLE}</title><meta name="qg-revision" content="${revision}"></head></html>`;
  /** @param {Partial<{ status: number, url: string, body: string, location: string }>} r */
  const fake = (r) => async (_url, init) => {
    assert.equal(init.redirect, "manual", "the check must not follow redirects");
    return {
      status: r.status ?? 200,
      url: r.url ?? URL_ + "/",
      headers: new Headers(r.location ? { location: r.location } : {}),
      text: async () => r.body ?? page("aaaaaaaaaaaaaaaa"),
    };
  };

  it("passes with the expected host, title and revision", async () => {
    const r = await checkComingSoonProduction(URL_, { expectedRevision: "aaaaaaaaaaaaaaaa", fetchImpl: fake({}) });
    assert.deepEqual(r, { ok: true, status: 200, titleFound: true, revision: "aaaaaaaaaaaaaaaa" });
  });

  it("fails on an older release with the same title", async () => {
    const r = await checkComingSoonProduction(URL_, {
      expectedRevision: "aaaaaaaaaaaaaaaa",
      fetchImpl: fake({ body: page("bbbbbbbbbbbbbbbb") }),
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /revision is bbbbbbbbbbbbbbbb, expected aaaaaaaaaaaaaaaa/);
  });

  it("fails when the page has no revision tag", async () => {
    const r = await checkComingSoonProduction(URL_, {
      expectedRevision: "aaaaaaaaaaaaaaaa",
      fetchImpl: fake({ body: `<title>${EXPECTED_COMING_SOON_TITLE}</title>` }),
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /revision is missing/);
  });

  it("fails on a redirect and names only the target host", async () => {
    const r = await checkComingSoonProduction(URL_, {
      fetchImpl: fake({ status: 301, location: "https://elsewhere.example/landing?token=secret" }),
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /301 redirect to elsewhere\.example\.$/);
    assert.doesNotMatch(r.error, /token/);
  });

  it("fails when the response came from another host", async () => {
    const r = await checkComingSoonProduction(URL_, { fetchImpl: fake({ url: "https://other.example/" }) });
    assert.equal(r.ok, false);
    assert.match(r.error, /came from other\.example, expected queerglobal\.grandkru\.com/);
  });

  it("does not accept the title text elsewhere in the body", async () => {
    assert.equal(htmlContainsTitle(`<title>Other</title><p>${EXPECTED_COMING_SOON_TITLE}</p>`), false);
    assert.equal(htmlContainsTitle(`<title>${EXPECTED_COMING_SOON_TITLE} (archived)</title>`), false);
  });

  it("never puts the response body in a failure", async () => {
    const r = await checkComingSoonProduction(URL_, { fetchImpl: fake({ status: 500, body: "SECRET-BODY-TEXT" }) });
    assert.equal(r.ok, false);
    assert.doesNotMatch(JSON.stringify(r), /SECRET-BODY-TEXT/);
  });

  it("the CLI expects the revision of the checked-out public/ and logs no body", async () => {
    const lines = [];
    const orig = { log: console.log, error: console.error };
    console.log = (m) => lines.push(String(m));
    console.error = (m) => lines.push(String(m));
    try {
      const code = await runComingSoonCheck([URL_], {
        expectedRevision: "aaaaaaaaaaaaaaaa",
        maxTotalMs: 0,
        logFn: () => {},
        fetchImpl: fake({ body: page("bbbbbbbbbbbbbbbb") + "SECRET-BODY-TEXT" }),
      });
      assert.equal(code, 1);
    } finally {
      Object.assign(console, orig);
    }
    assert.doesNotMatch(lines.join("\n"), /SECRET-BODY-TEXT/);
    assert.match(lines.join("\n"), /expected aaaaaaaaaaaaaaaa/);
  });
  it("--any-revision accepts an older release's page (manual Worker rollback)", async () => {
    const orig = { log: console.log, error: console.error };
    console.log = () => {};
    console.error = () => {};
    try {
      const code = await runComingSoonCheck([URL_, "--any-revision"], {
        expectedRevision: "aaaaaaaaaaaaaaaa",
        maxTotalMs: 0,
        logFn: () => {},
        fetchImpl: fake({ body: page("bbbbbbbbbbbbbbbb") }),
      });
      assert.equal(code, 0);
    } finally {
      Object.assign(console, orig);
    }
  });

  it("--any-revision still fails a page without the exact title", async () => {
    const orig = { log: console.log, error: console.error };
    console.log = () => {};
    console.error = () => {};
    try {
      const code = await runComingSoonCheck(["--any-revision", URL_], {
        maxTotalMs: 0,
        logFn: () => {},
        fetchImpl: fake({ body: "<html><head><title>Something else</title></head></html>" }),
      });
      assert.equal(code, 1);
    } finally {
      Object.assign(console, orig);
    }
  });

  /** Quiet console while running the CLI, returning its exit code and output. */
  const quietly = async (fn) => {
    const lines = [];
    const orig = { log: console.log, error: console.error };
    console.log = (m) => lines.push(String(m));
    console.error = (m) => lines.push(String(m));
    try {
      return { code: await fn(), out: lines.join("\n") };
    } finally {
      Object.assign(console, orig);
    }
  };

  /** A release's public/ folder in its own checkout, with a page that differs from this checkout's. */
  const releasePublic = () => {
    const dir = path.join(mkdtempTracked("release-public-"), "public");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "index.html"), `<html><head><title>${EXPECTED_COMING_SOON_TITLE}</title><meta name="qg-revision" content=""></head><body>older release</body></html>`);
    return dir;
  };

  it("--public-dir expects the release folder's revision, not this checkout's (release-tag redeploy)", async () => {
    const dir = releasePublic();
    const releaseRevision = computeSiteRevision(dir);
    const ok = await quietly(() =>
      runComingSoonCheck([URL_, "--public-dir", dir], { maxTotalMs: 0, logFn: () => {}, fetchImpl: fake({ body: page(releaseRevision) }) }),
    );
    assert.equal(ok.code, 0, ok.out);
    const checkoutRevision = computeSiteRevision(path.resolve("public"));
    assert.notEqual(checkoutRevision, releaseRevision);
    const stale = await quietly(() =>
      runComingSoonCheck([URL_, "--public-dir", dir], { maxTotalMs: 0, logFn: () => {}, fetchImpl: fake({ body: page(checkoutRevision) }) }),
    );
    assert.equal(stale.code, 1);
    assert.match(stale.out, new RegExp(`expected ${releaseRevision}`));
  });

  it("--public-dir without an index.html refuses (exit 2) before any request", async () => {
    let called = false;
    const r = await quietly(() =>
      runComingSoonCheck([URL_, "--public-dir", mkdtempTracked("empty-public-")], {
        maxTotalMs: 0,
        logFn: () => {},
        fetchImpl: async () => {
          called = true;
          throw new Error("must not fetch");
        },
      }),
    );
    assert.equal(r.code, 2);
    assert.match(r.out, /expected revision is unknown/);
    assert.equal(called, false);
  });
});

describe("parseCheckArgs", () => {
  it("reads the URL, --any-revision and --public-dir in any order", () => {
    assert.deepEqual(parseCheckArgs([]), { ok: true, url: "https://queerglobal.grandkru.com", anyRevision: false, publicDir: undefined });
    assert.deepEqual(parseCheckArgs(["--public-dir", "../r/public", "https://x.example"]), {
      ok: true,
      url: "https://x.example",
      anyRevision: false,
      publicDir: "../r/public",
    });
    assert.deepEqual(parseCheckArgs(["--any-revision", "https://x.example"]), { ok: true, url: "https://x.example", anyRevision: true, publicDir: undefined });
  });

  it("refuses a missing folder, both revision options together, or two URLs", () => {
    assert.match(parseCheckArgs(["--public-dir"]).error, /needs a folder/);
    assert.match(parseCheckArgs(["--public-dir", "--any-revision"]).error, /needs a folder/);
    assert.match(parseCheckArgs(["--any-revision", "--public-dir", "p"]).error, /can't be used together/);
    assert.match(parseCheckArgs(["https://a", "https://b"]).error, /one URL/);
  });
});
