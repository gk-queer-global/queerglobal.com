import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  HANDOFF_ENV,
  checkGithubSecretUpdated,
  readHandoffInput,
  runVerifyDopplerTokenHandoffCli,
  verifyDopplerTokenHandoff,
} from "./verify-doppler-token-handoff.mjs";

const NEW_TOKEN = "dp.st.prd.new_token_value_0000000000";
const GH_TOKEN = "ghp_handoff_test_token_000000000000";
const PLAN_START = "2026-12-14T14:00:00.250Z";

const ENV = Object.freeze({
  HANDOFF_DOPPLER_TOKEN: NEW_TOKEN,
  HANDOFF_DOPPLER_PROJECT: "queerglobal",
  HANDOFF_DOPPLER_CONFIG: "prd",
  HANDOFF_GITHUB_TOKEN: GH_TOKEN,
  HANDOFF_GITHUB_OWNER: "gk-queer-global",
  HANDOFF_GITHUB_REPO: "queerglobal.com",
  HANDOFF_GITHUB_ENVIRONMENT: "production",
  HANDOFF_SECRET_NAME: "DOPPLER_TOKEN",
  HANDOFF_NOT_BEFORE: PLAN_START,
});

/**
 * A stand-in for Doppler and GitHub that records each request.
 * @param {{ dopplerStatus?: number, githubStatus?: number, updatedAt?: string, throwOn?: "doppler" | "github" }} [o]
 */
function standIn(o = {}) {
  /** @type {{ url: string, auth: string }[]} */
  const requests = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (url, init) => {
    const u = String(url);
    requests.push({ url: u, auth: /** @type {any} */ (init?.headers)?.Authorization ?? "" });
    if (u.startsWith("https://api.doppler.com/")) {
      if (o.throwOn === "doppler") throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify({ SECRET_VALUE: "must-not-be-printed" }), { status: o.dopplerStatus ?? 200 });
    }
    if (u.startsWith("https://api.github.com/")) {
      if (o.throwOn === "github") throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify({ name: "DOPPLER_TOKEN", updated_at: o.updatedAt ?? "2026-12-14T14:00:05Z" }), {
        status: o.githubStatus ?? 200,
      });
    }
    throw new Error(`unexpected URL ${u}`);
  };
  return { fetchImpl, requests };
}

describe("readHandoffInput", () => {
  it("names every missing variable", () => {
    const r = readHandoffInput({ HANDOFF_DOPPLER_TOKEN: NEW_TOKEN });
    assert.equal(r.ok, false);
    for (const k of HANDOFF_ENV.slice(1)) assert.match(r.error, new RegExp(k));
  });

  it("rejects a start time that is not a timestamp", () => {
    const r = readHandoffInput({ ...ENV, HANDOFF_NOT_BEFORE: "yesterday-ish" });
    assert.deepEqual(r, { ok: false, error: "HANDOFF_NOT_BEFORE is not a timestamp." });
  });
});

describe("verifyDopplerTokenHandoff", () => {
  it("passes when the new token reads its config and GitHub's secret was updated during this apply", async () => {
    const s = standIn();
    assert.deepEqual(await verifyDopplerTokenHandoff({ env: ENV, fetchImpl: s.fetchImpl }), { ok: true });
    assert.equal(s.requests.length, 2);
    assert.equal(
      s.requests[0].url,
      "https://api.doppler.com/v3/configs/config/secrets/download?project=queerglobal&config=prd&format=json",
    );
    assert.equal(s.requests[0].auth, `Bearer ${NEW_TOKEN}`, "Doppler is called with the NEW token");
    assert.equal(s.requests[1].url, "https://api.github.com/repos/gk-queer-global/queerglobal.com/environments/production/secrets/DOPPLER_TOKEN");
    assert.equal(s.requests[1].auth, `Bearer ${GH_TOKEN}`);
  });

  it("fails without asking GitHub when the new token can't read its config", async () => {
    const s = standIn({ dopplerStatus: 403 });
    const r = await verifyDopplerTokenHandoff({ env: ENV, fetchImpl: s.fetchImpl });
    assert.equal(r.ok, false);
    assert.match(r.error, /could not read queerglobal\/prd \(HTTP 403\)/);
    assert.equal(s.requests.length, 1);
  });

  it("fails when Doppler can't be reached", async () => {
    const r = await verifyDopplerTokenHandoff({ env: ENV, fetchImpl: standIn({ throwOn: "doppler" }).fetchImpl });
    assert.equal(r.ok, false);
    assert.match(r.error, /request failed/);
  });

  it("fails when GitHub's secret is older than the plan, so the new token never reached GitHub", async () => {
    const r = await verifyDopplerTokenHandoff({ env: ENV, fetchImpl: standIn({ updatedAt: "2026-12-14T13:59:59Z" }).fetchImpl });
    assert.equal(r.ok, false);
    assert.match(r.error, /before this apply started/);
  });

  it("accepts an update in the same second the plan started (GitHub reports whole seconds)", async () => {
    const r = await verifyDopplerTokenHandoff({ env: ENV, fetchImpl: standIn({ updatedAt: "2026-12-14T14:00:00Z" }).fetchImpl });
    assert.deepEqual(r, { ok: true });
  });

  it("fails when GitHub's secret can't be read or has no update time", async () => {
    const missing = await verifyDopplerTokenHandoff({ env: ENV, fetchImpl: standIn({ githubStatus: 404 }).fetchImpl });
    assert.match(missing.error, /could not be read \(HTTP 404\)/);
    const s = standIn();
    const noTime = await checkGithubSecretUpdated(
      /** @type {Record<string,string>} */ ({ ...ENV }),
      async () => new Response(JSON.stringify({ name: "DOPPLER_TOKEN" }), { status: 200 }),
    );
    assert.match(noTime.error, /no update time/);
    assert.equal(s.requests.length, 0);
  });
});

describe("runVerifyDopplerTokenHandoffCli", () => {
  it("never prints a token or the Doppler response body, pass or fail", async () => {
    for (const o of [{}, { dopplerStatus: 401 }, { updatedAt: "2020-01-01T00:00:00Z" }]) {
      /** @type {string[]} */
      const out = [];
      const code = await runVerifyDopplerTokenHandoffCli({
        env: ENV,
        fetchImpl: standIn(o).fetchImpl,
        log: (s) => out.push(s),
        error: (s) => out.push(s),
      });
      assert.equal(code, Object.keys(o).length === 0 ? 0 : 1);
      assert.doesNotMatch(out.join("\n"), new RegExp(`${NEW_TOKEN}|${GH_TOKEN}|must-not-be-printed`));
      if (code === 1) assert.match(out.join("\n"), /old token stays active/);
    }
  });

  it("as a process, exits 1 and names the missing inputs when run with no environment", () => {
    const r = spawnSync(process.execPath, ["scripts/verify-doppler-token-handoff.mjs"], { env: {}, encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /missing: HANDOFF_DOPPLER_TOKEN/);
  });
});

describe("bootstrap stack wiring for the token handoff", () => {
  const main = fs.readFileSync(path.join("infra", "bootstrap", "main.tf"), "utf8");
  const token = main.slice(main.indexOf('resource "doppler_service_token" "github_actions_production"'));
  const tokenBlock = token.slice(0, token.indexOf("\n}\n"));
  const handoff = main.slice(main.indexOf('resource "terraform_data" "doppler_token_handoff"'));

  it("creates the replacement token before destroying the old one", () => {
    assert.match(tokenBlock, /create_before_destroy\s*=\s*true/);
  });

  it("runs the verifier after the GitHub secret write, on every new token, through this module's script", () => {
    assert.match(handoff, /triggers_replace\s*=\s*\[doppler_service_token\.github_actions_production\.id\]/);
    assert.match(handoff, /depends_on\s*=\s*\[github_actions_environment_secret\.doppler_token\]/);
    assert.match(handoff, /scripts\/verify-doppler-token-handoff\.mjs/);
    assert.ok(fs.existsSync(path.join("infra", "bootstrap", "..", "..", "scripts", "verify-doppler-token-handoff.mjs")));
  });

  it("passes every input the verifier reads, and the token only through the environment", () => {
    for (const k of HANDOFF_ENV) assert.match(handoff, new RegExp(`\\b${k}\\s*=`), `${k} not passed`);
    const command = handoff.match(/command\s*=\s*"(.*)"/)?.[1] ?? "";
    assert.doesNotMatch(command, /\.key\b|var\.github_token|doppler_service_token/);
  });

  it("only the offline mock apply turns the check off", () => {
    const vars = fs.readFileSync(path.join("infra", "bootstrap", "variables.tf"), "utf8");
    assert.match(vars, /variable "verify_doppler_token_handoff" \{[^}]*default\s*=\s*true/s);
    const mock = fs.readFileSync(path.join("infra", "bootstrap", "mock.tofutest.hcl"), "utf8");
    assert.equal(mock.match(/verify_doppler_token_handoff\s*=\s*false/g)?.length, 1);
    assert.match(mock.split('run "apply_mock"')[1], /verify_doppler_token_handoff\s*=\s*false/);
  });
});
