import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { runBootstrapE2ePreflight } from "./test-helpers/bootstrap-e2e-preflight.mjs";
import {
  dopplerManagementTokenLooksValid,
  dopplerProjectUrl,
  preflightBootstrapDopplerProject,
  preflightBootstrapGithubAdmin,
} from "./preflight-bootstrap.mjs";

describe("dopplerManagementTokenLooksValid", () => {
  it("accepts personal and service account tokens", () => {
    assert.equal(dopplerManagementTokenLooksValid("dp.pt.abc"), true);
    assert.equal(dopplerManagementTokenLooksValid("dp.sa.abc"), true);
  });

  it("rejects config service tokens", () => {
    assert.equal(dopplerManagementTokenLooksValid("dp.st.abc"), false);
  });
});

describe("preflightBootstrapGithubAdmin", () => {
  it("requires permissions.admin on the repository", async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({ permissions: { admin: true } }),
    });
    const result = await preflightBootstrapGithubAdmin({
      githubToken: "ghp_test",
      fetchImpl,
    });
    assert.equal(result.ok, true);
  });
});

describe("preflightBootstrapDopplerProject", () => {
  it("reads the Doppler project with a management token", async () => {
    const fetchImpl = async (url) => {
      assert.equal(String(url), "https://api.doppler.com/v3/projects/project?project=queerglobal");
      return { ok: true, json: async () => ({ id: "proj" }) };
    };
    const result = await preflightBootstrapDopplerProject({
      dopplerToken: "dp.pt.test",
      dopplerProject: "queerglobal",
      fetchImpl,
    });
    assert.equal(result.ok, true);
  });
});

describe("e2e preflight helper marker", () => {
  it("writes a marker file only after the real preflight passes", async () => {
    const { mkdtempTracked, rmTracked } = await import("./test-helpers/test-temp.mjs");
    const markerDir = mkdtempTracked("preflight-marker-");
    const marker = path.join(markerDir, "ok");
    process.env.CLOUDFLARE_API_TOKEN = "cf-test-token";
    process.env.TF_VAR_cloudflare_account_id = "0123456789abcdef0123456789abcdef";
    process.env.TF_VAR_github_token = "ghp_test";
    process.env.TF_VAR_doppler_management_token = "dp.pt.test";
    process.env.TF_VAR_doppler_project = "queerglobal";
    const code = await runBootstrapE2ePreflight(marker);
    assert.equal(code, 0);
    const contents = await fs.readFile(marker, "utf8");
    assert.ok(contents.length > 0);
    rmTracked(markerDir);
  });
});

describe("Doppler project lookup route (GKT-2188 review)", () => {
  it("puts the slug in the project query parameter on /v3/projects/project", () => {
    const u = new URL(dopplerProjectUrl("queerglobal"));
    assert.equal(u.origin, "https://api.doppler.com");
    assert.equal(u.pathname, "/v3/projects/project");
    assert.equal(u.searchParams.get("project"), "queerglobal");
  });

  it("encodes the slug instead of splicing it into the path", () => {
    const u = new URL(dopplerProjectUrl("a/b?c=d"));
    assert.equal(u.pathname, "/v3/projects/project");
    assert.equal(u.searchParams.get("project"), "a/b?c=d");
  });

  it("the preflight calls that route once with the management token", async () => {
    /** @type {string[]} */
    const calls = [];
    const r = await preflightBootstrapDopplerProject({
      dopplerToken: "dp.pt.x",
      dopplerProject: "queerglobal",
      fetchImpl: async (url, init) => {
        calls.push(String(url));
        assert.equal(init?.headers?.Authorization, "Bearer dp.pt.x");
        return { ok: true, status: 200, statusText: "OK", json: async () => ({ project: { id: "queerglobal" } }) };
      },
    });
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(calls, ["https://api.doppler.com/v3/projects/project?project=queerglobal"]);
  });
});
