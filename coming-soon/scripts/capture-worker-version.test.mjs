import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { captureWorkerVersionId, probePreviousWorker } from "./capture-worker-version.mjs";
import { NO_PREVIOUS_WORKER_VERSION } from "./worker-rollback.mjs";
import { mkdtempTracked } from "./test-helpers/test-temp.mjs";

const VERSION = "11111111-2222-3333-4444-555555555555";
const INPUT = {
  accountId: "acct",
  apiToken: "token",
  scriptName: "queerglobal-grandkru",
  hostname: "queerglobal.grandkru.com",
};

/** @param {number} status @param {unknown} body */
const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 404 ? "Not Found" : "",
  json: async () => body,
});

const SCRIPT_NOT_FOUND = reply(404, { success: false, errors: [{ message: "workers.api.error.script_not_found", code: 10007 }] });
const NO_DOMAINS = reply(200, { success: true, result: [] });

/**
 * A fake Cloudflare API: answers the deployments route and the custom-domains route
 * separately, and records every URL it was asked for.
 *
 * @param {{ deployments: ReturnType<typeof reply>, domains?: ReturnType<typeof reply> }} routes
 */
function fakeCloudflare(routes) {
  /** @type {string[]} */
  const urls = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (url) => {
    urls.push(String(url));
    if (String(url).includes("/workers/scripts/")) {
      return /** @type {any} */ (routes.deployments);
    }
    if (String(url).includes("/workers/domains")) {
      if (!routes.domains) throw new Error("domain lookup was not expected");
      return /** @type {any} */ (routes.domains);
    }
    throw new Error(`unexpected URL ${url}`);
  };
  return { fetchImpl, urls };
}

describe("probePreviousWorker", () => {
  it("returns the live version when the Worker has one", async () => {
    const { fetchImpl, urls } = fakeCloudflare({
      deployments: reply(200, { success: true, result: { deployments: [{ versions: [{ version_id: VERSION, percentage: 100 }] }] } }),
    });
    assert.deepEqual(await probePreviousWorker({ ...INPUT, fetchImpl }), { kind: "existing", versionId: VERSION });
    assert.equal(urls.length, 1, "no domain lookup is needed when a version exists");
  });

  it("refuses to deploy over a traffic split that rollback could not restore", async () => {
    const other = "66666666-7777-4888-9999-000000000000";
    const { fetchImpl } = fakeCloudflare({
      deployments: reply(200, {
        success: true,
        result: { deployments: [{ versions: [{ version_id: VERSION, percentage: 90 }, { version_id: other, percentage: 10 }] }] },
      }),
    });
    await assert.rejects(probePreviousWorker({ ...INPUT, fetchImpl }), /traffic split .*90%.*10%/);
  });

  it("records the first version with traffic over a split when the caller allows it (manual rollback)", async () => {
    const other = "66666666-7777-4888-9999-000000000000";
    const { fetchImpl } = fakeCloudflare({
      deployments: reply(200, {
        success: true,
        result: { deployments: [{ versions: [{ version_id: VERSION, percentage: 90 }, { version_id: other, percentage: 10 }] }] },
      }),
    });
    assert.deepEqual(await probePreviousWorker({ ...INPUT, fetchImpl, allowSplit: true }), { kind: "existing", versionId: VERSION });
  });

  it("accepts a deployment whose second version carries 0% of traffic", async () => {
    const other = "66666666-7777-4888-9999-000000000000";
    const { fetchImpl } = fakeCloudflare({
      deployments: reply(200, {
        success: true,
        result: { deployments: [{ versions: [{ version_id: VERSION, percentage: 100 }, { version_id: other, percentage: 0 }] }] },
      }),
    });
    assert.deepEqual(await probePreviousWorker({ ...INPUT, fetchImpl }), { kind: "existing", versionId: VERSION });
  });

  it("proves a first deploy only with the not-found code and no custom domain", async () => {
    const { fetchImpl, urls } = fakeCloudflare({ deployments: SCRIPT_NOT_FOUND, domains: NO_DOMAINS });
    const r = await probePreviousWorker({ ...INPUT, fetchImpl });
    assert.equal(r.kind, "absent");
    assert.match(urls[1], /\/accounts\/acct\/workers\/domains\?hostname=queerglobal\.grandkru\.com$/);
  });

  it("refuses when the Worker exists but has no deployments", async () => {
    const { fetchImpl } = fakeCloudflare({ deployments: reply(200, { success: true, result: { deployments: [] } }) });
    await assert.rejects(probePreviousWorker({ ...INPUT, fetchImpl }), /exists but has no usable deployed version/);
  });

  it("refuses when the latest deployment has no version", async () => {
    const { fetchImpl } = fakeCloudflare({
      deployments: reply(200, { success: true, result: { deployments: [{ versions: [] }] } }),
    });
    await assert.rejects(probePreviousWorker({ ...INPUT, fetchImpl }), /no usable deployed version/);
  });

  it("does not take a 'script not found' message without the error code as proof", async () => {
    const { fetchImpl } = fakeCloudflare({
      deployments: reply(500, { success: false, errors: [{ message: "Script not found", code: 10013 }] }),
    });
    await assert.rejects(probePreviousWorker({ ...INPUT, fetchImpl }), /List deployments failed \(HTTP 500\)/);
  });

  it("refuses on an outage or an auth failure", async () => {
    for (const deployments of [
      reply(503, { success: false, errors: [{ message: "Service Unavailable", code: 10000 }] }),
      reply(403, { success: false, errors: [{ message: "Authentication error", code: 10000 }] }),
    ]) {
      const { fetchImpl } = fakeCloudflare({ deployments });
      await assert.rejects(probePreviousWorker({ ...INPUT, fetchImpl }), /List deployments failed/);
    }
  });

  it("refuses when the hostname is already attached to a Worker", async () => {
    const { fetchImpl } = fakeCloudflare({
      deployments: SCRIPT_NOT_FOUND,
      domains: reply(200, { success: true, result: [{ hostname: "queerglobal.grandkru.com", service: "other-worker" }] }),
    });
    await assert.rejects(probePreviousWorker({ ...INPUT, fetchImpl }), /already attached to: other-worker/);
  });

  it("ignores domains for other hostnames in the lookup result", async () => {
    const { fetchImpl } = fakeCloudflare({
      deployments: SCRIPT_NOT_FOUND,
      domains: reply(200, { success: true, result: [{ hostname: "activism.grandkru.com", service: "activism-grandkru-hub" }] }),
    });
    assert.equal((await probePreviousWorker({ ...INPUT, fetchImpl })).kind, "absent");
  });

  it("refuses when the domain lookup fails or returns an unexpected shape", async () => {
    for (const domains of [
      reply(403, { success: false, errors: [{ message: "Authentication error" }] }),
      reply(200, { success: true, result: { domains: [] } }),
    ]) {
      const { fetchImpl } = fakeCloudflare({ deployments: SCRIPT_NOT_FOUND, domains });
      await assert.rejects(probePreviousWorker({ ...INPUT, fetchImpl }), /List custom domains/);
    }
  });
});

describe("captureWorkerVersionId", () => {
  it("writes the no-previous marker on a proven first deploy", async () => {
    const outputPath = path.join(mkdtempTracked("capture-worker-"), "previous-version");
    const { fetchImpl } = fakeCloudflare({ deployments: SCRIPT_NOT_FOUND, domains: NO_DOMAINS });

    const versionId = await captureWorkerVersionId({ ...INPUT, outputPath, fetchImpl });

    assert.equal(versionId, null);
    assert.equal(fs.readFileSync(outputPath, "utf8"), `${NO_PREVIOUS_WORKER_VERSION}\n`);
  });

  it("writes the live version ID when one exists", async () => {
    const outputPath = path.join(mkdtempTracked("capture-worker-"), "previous-version");
    const { fetchImpl } = fakeCloudflare({
      deployments: reply(200, { success: true, result: { deployments: [{ versions: [{ version_id: VERSION, percentage: 100 }] }] } }),
    });
    assert.equal(await captureWorkerVersionId({ ...INPUT, outputPath, fetchImpl }), VERSION);
    assert.equal(fs.readFileSync(outputPath, "utf8"), `${VERSION}\n`);
  });

  it("writes no marker at all when the evidence is ambiguous", async () => {
    const dir = mkdtempTracked("capture-worker-");
    const outputPath = path.join(dir, "previous-version");
    const { fetchImpl } = fakeCloudflare({ deployments: reply(200, { success: true, result: { deployments: [] } }) });

    await assert.rejects(captureWorkerVersionId({ ...INPUT, outputPath, fetchImpl }));
    assert.equal(fs.existsSync(outputPath), false, "no marker file, so the cleanup step refuses to run");
    assert.deepEqual(fs.readdirSync(dir), [], "no temporary file left behind");
  });
});
