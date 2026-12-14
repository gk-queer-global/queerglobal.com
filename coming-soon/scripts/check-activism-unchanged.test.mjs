import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  classifyActivismResult,
  judgeActivism,
  probeActivism,
  runActivismUnchangedCheck,
  activismHtmlLooksUnchanged,
  checkActivismUnchanged,
} from "./check-activism-unchanged.mjs";
import { EXPECTED_COMING_SOON_TITLE } from "./check-production-site.mjs";

describe("activismHtmlLooksUnchanged", () => {
  it("passes when the coming-soon title is absent", () => {
    assert.equal(activismHtmlLooksUnchanged("<title>Activism hub</title>"), true);
  });

  it("fails when the queerglobal coming-soon title appears", () => {
    assert.equal(
      activismHtmlLooksUnchanged(`<title>${EXPECTED_COMING_SOON_TITLE}</title>`),
      false,
    );
  });
});

describe("checkActivismUnchanged", () => {
  it("returns ok when fetch succeeds with HTTP 200 without the forbidden title", async () => {
    const fetchImpl = async () => ({
      status: 200,
      text: async () => "<title>Activism hub</title>",
    });
    const result = await checkActivismUnchanged("https://activism.example", { fetchImpl });
    assert.equal(result.ok, true);
  });

  it("returns ok with HTTP 401 (Basic Auth) when body is not coming-soon", async () => {
    const fetchImpl = async () => ({
      status: 401,
      text: async () => "<title>Activism hub</title>",
    });
    const result = await checkActivismUnchanged("https://activism.example", { fetchImpl });
    assert.equal(result.ok, true);
  });

  it("fails when HTTP status is neither 200 nor 401", async () => {
    const fetchImpl = async () => ({
      status: 500,
      text: async () => "<title>Activism hub</title>",
    });
    const result = await checkActivismUnchanged("https://activism.example", { fetchImpl });
    assert.equal(result.ok, false);
  });

  it("fails when the coming-soon title appears even with HTTP 200", async () => {
    const fetchImpl = async () => ({
      status: 200,
      text: async () => `<title>${EXPECTED_COMING_SOON_TITLE}</title>`,
    });
    const result = await checkActivismUnchanged("https://activism.example", { fetchImpl });
    assert.equal(result.ok, false);
  });
});

describe("Activism baseline and verdict (GKT-2188 review)", () => {
  const URL_ = "https://activism.grandkru.com";
  /** @param {Array<number | "throw" | "leak">} answers one per attempt */
  const fakeSequence = (answers) => {
    let i = 0;
    const calls = { n: 0 };
    /** @type {typeof fetch} */
    const fetchImpl = async () => {
      calls.n += 1;
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a === "throw") throw new Error("connect ECONNREFUSED");
      if (a === "leak") return /** @type {any} */ ({ status: 200, text: async () => `<title>${EXPECTED_COMING_SOON_TITLE}</title>` });
      return /** @type {any} */ ({ status: a, text: async () => "<title>Activism</title>" });
    };
    return { fetchImpl, calls };
  };
  const noSleep = async () => {};

  it("classifies only the coming-soon title as a leak", () => {
    assert.equal(classifyActivismResult({ ok: true }), "healthy");
    assert.equal(
      classifyActivismResult({ ok: false, error: `${URL_} unexpectedly includes coming-soon title text: ${EXPECTED_COMING_SOON_TITLE}` }),
      "coming-soon-leak",
    );
    assert.equal(classifyActivismResult({ ok: false, error: "Expected HTTP 200 or 401, got 503." }), "unavailable");
  });

  it("retries a transient outage and passes when it clears", async () => {
    const { fetchImpl, calls } = fakeSequence([503, "throw", 401]);
    const r = await probeActivism(URL_, { fetchImpl, sleepFn: noSleep, attempts: 3 });
    assert.deepEqual([r.state, r.attempts, calls.n], ["healthy", 3, 3]);
  });

  it("stops at the attempt limit on a lasting outage", async () => {
    const { fetchImpl, calls } = fakeSequence([503]);
    const r = await probeActivism(URL_, { fetchImpl, sleepFn: noSleep, attempts: 3 });
    assert.deepEqual([r.state, calls.n], ["unavailable", 3]);
  });

  it("does not retry a leak", async () => {
    const { fetchImpl, calls } = fakeSequence(["leak"]);
    const r = await probeActivism(URL_, { fetchImpl, sleepFn: noSleep, attempts: 3 });
    assert.deepEqual([r.state, calls.n], ["coming-soon-leak", 1]);
  });

  it("fails the deploy only on a leak, whatever the baseline", () => {
    for (const baseline of ["healthy", "unavailable", null]) {
      assert.equal(judgeActivism("coming-soon-leak", /** @type {any} */ (baseline)).exitCode, 1);
      assert.equal(judgeActivism("unavailable", /** @type {any} */ (baseline)).exitCode, 0);
      assert.equal(judgeActivism("healthy", /** @type {any} */ (baseline)).exitCode, 0);
    }
    assert.match(judgeActivism("unavailable", "healthy").message, /was healthy before the deploy/);
    assert.match(judgeActivism("unavailable", "unavailable").message, /already unavailable before the deploy/);
  });

  it("CLI: --baseline records the state and never fails", async () => {
    const files = new Map();
    const { fetchImpl } = fakeSequence([503]);
    const code = await runActivismUnchangedCheck(["--baseline", "b.txt", URL_], {
      fetchImpl,
      sleepFn: noSleep,
      writeFile: (p, s) => files.set(p, s),
    });
    assert.equal(code, 0);
    assert.equal(files.get("b.txt"), "unavailable\n");
  });

  it("CLI: --compare warns on an outage and fails on a leak", async () => {
    const lines = [];
    const orig = { log: console.log, error: console.error };
    console.log = (m) => lines.push(String(m));
    console.error = (m) => lines.push(String(m));
    try {
      const outage = fakeSequence([503]);
      assert.equal(
        await runActivismUnchangedCheck(["--compare", "b.txt", URL_], {
          fetchImpl: outage.fetchImpl,
          sleepFn: noSleep,
          readFile: () => "healthy\n",
        }),
        0,
      );
      assert.match(lines.join("\n"), /::warning title=Activism check::.*was healthy before the deploy/);
      const leak = fakeSequence(["leak"]);
      assert.equal(
        await runActivismUnchangedCheck(["--compare", "missing.txt", URL_], {
          fetchImpl: leak.fetchImpl,
          sleepFn: noSleep,
          readFile: () => {
            throw new Error("ENOENT");
          },
        }),
        1,
      );
    } finally {
      Object.assign(console, orig);
    }
  });

  it("CLI: a flag without a file is refused", async () => {
    const orig = console.error;
    console.error = () => {};
    try {
      assert.equal(await runActivismUnchangedCheck(["--baseline"]), 1);
    } finally {
      console.error = orig;
    }
  });
});
