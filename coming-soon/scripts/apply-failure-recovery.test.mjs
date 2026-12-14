import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  APPLY_RECOVERY_ACTIONS,
  decideApplyFailureRecovery,
  readLiveWorker,
  recoverFromFailedApply,
  runApplyFailureRecoveryCli,
} from "./apply-failure-recovery.mjs";
import { DEPLOY_WORKFLOW_PATH } from "./lib/workflow-paths.mjs";
import { mkdtempTracked, rmTracked } from "./test-helpers/test-temp.mjs";
import { workflowStepRun } from "./test-helpers/workflow-step.mjs";
import { NO_PREVIOUS_WORKER_VERSION } from "./worker-rollback.mjs";

const PREVIOUS = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const SCRIPT = "queerglobal-grandkru";

/**
 * A stand-in Cloudflare that keeps one Worker's live version and records every call.
 *
 * @param {{ live: string | null | "absent", deployFails?: boolean, ignoreDeploy?: boolean, listStatus?: number }} state
 */
function standInCloudflare(state) {
  /** @type {Array<{ method: string, url: string, body?: unknown }>} */
  const calls = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: String(url), body });
    assert.match(String(init.headers?.Authorization ?? ""), /^Bearer \S+$/);
    assert.ok(String(url).includes(`/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/deployments`), `unexpected route ${url}`);
    if (method === "POST") {
      if (state.deployFails) {
        return { ok: false, status: 500, statusText: "Server Error", json: async () => ({ success: false, errors: [{ message: "stand-in outage" }] }) };
      }
      if (!state.ignoreDeploy) {
        state.live = body.versions[0].version_id;
      }
      return { ok: true, status: 200, json: async () => ({ success: true, result: { id: "dep-new" } }) };
    }
    if (state.listStatus) {
      return { ok: false, status: state.listStatus, statusText: "Error", json: async () => ({ success: false, errors: [{ code: 10000, message: "stand-in auth error" }] }) };
    }
    if (state.live === "absent") {
      return { ok: false, status: 404, statusText: "Not Found", json: async () => ({ success: false, errors: [{ code: 10007, message: "This Worker does not exist on your account." }] }) };
    }
    const versions = state.live === null ? [] : [{ version_id: state.live, percentage: 100 }];
    return { ok: true, status: 200, json: async () => ({ success: true, result: { deployments: [{ id: "dep", versions }] } }) };
  };
  return { fetchImpl, calls };
}

const api = (fetchImpl) => ({ accountId: ACCOUNT, apiToken: "test-token", scriptName: SCRIPT, fetchImpl });

describe("decideApplyFailureRecovery (unit)", () => {
  it("cleans up after a failed first deploy without reading the live state", () => {
    const d = decideApplyFailureRecovery({ previous: `${NO_PREVIOUS_WORKER_VERSION}\n` });
    assert.equal(d.action, APPLY_RECOVERY_ACTIONS.CLEANUP);
  });

  it("does nothing to the Worker when the captured version is still live", () => {
    const d = decideApplyFailureRecovery({ previous: PREVIOUS, live: { exists: true, activeVersionId: PREVIOUS } });
    assert.equal(d.action, APPLY_RECOVERY_ACTIONS.NONE);
  });

  it("rolls back when the failed apply published a new version", () => {
    const d = decideApplyFailureRecovery({ previous: `${PREVIOUS}\n`, live: { exists: true, activeVersionId: NEW } });
    assert.equal(d.action, APPLY_RECOVERY_ACTIONS.ROLLBACK);
    assert.equal(d.targetVersionId, PREVIOUS);
  });

  it("refuses an empty capture file", () => {
    assert.throws(() => decideApplyFailureRecovery({ previous: " \n" }), /empty; refusing to guess/);
  });

  it("refuses a capture that is not a version ID", () => {
    assert.throws(() => decideApplyFailureRecovery({ previous: "latest", live: { exists: true, activeVersionId: NEW } }), /not a version ID/);
  });

  it("refuses when a Worker that existed before apply is gone", () => {
    assert.throws(() => decideApplyFailureRecovery({ previous: PREVIOUS, live: { exists: false } }), /gone now/);
  });

  it("refuses when the live deployment has no usable version", () => {
    assert.throws(() => decideApplyFailureRecovery({ previous: PREVIOUS, live: { exists: true, activeVersionId: null } }), /no deployment with a usable version/);
  });

  it("requires the live state when a version was captured", () => {
    assert.throws(() => decideApplyFailureRecovery({ previous: PREVIOUS }), /live Worker state is required/);
  });
});

describe("readLiveWorker", () => {
  it("reports absent only on Cloudflare's script-not-found code", async () => {
    const { fetchImpl } = standInCloudflare({ live: "absent" });
    assert.deepEqual(await readLiveWorker(api(fetchImpl)), { exists: false });
  });

  it("throws on any other API failure instead of calling the Worker absent", async () => {
    const { fetchImpl } = standInCloudflare({ live: PREVIOUS, listStatus: 403 });
    await assert.rejects(readLiveWorker(api(fetchImpl)), /List deployments failed \(HTTP 403\)/);
  });
});

describe("recoverFromFailedApply (integration with a stand-in Cloudflare)", () => {
  it("rolls back a published new version and confirms the captured one is live", async () => {
    const state = { live: NEW };
    const { fetchImpl, calls } = standInCloudflare(state);
    const d = await recoverFromFailedApply({ previous: PREVIOUS, ...api(fetchImpl) });
    assert.equal(d.action, "rollback");
    assert.equal(state.live, PREVIOUS);
    assert.deepEqual(calls.map((c) => c.method), ["GET", "POST", "GET"]);
    assert.deepEqual(calls[1].body, { strategy: "percentage", versions: [{ version_id: PREVIOUS, percentage: 100 }] });
  });

  it("fails when the rollback is accepted but the captured version is not live afterwards", async () => {
    const { fetchImpl } = standInCloudflare({ live: NEW, ignoreDeploy: true });
    await assert.rejects(recoverFromFailedApply({ previous: PREVIOUS, ...api(fetchImpl) }), /Rollback was sent, but the Worker serves/);
  });

  it("fails when Cloudflare refuses the rollback", async () => {
    const { fetchImpl } = standInCloudflare({ live: NEW, deployFails: true });
    await assert.rejects(recoverFromFailedApply({ previous: PREVIOUS, ...api(fetchImpl) }), /Deploy version failed/);
  });

  it("sends no write when the captured version is still live", async () => {
    const { fetchImpl, calls } = standInCloudflare({ live: PREVIOUS });
    const d = await recoverFromFailedApply({ previous: PREVIOUS, ...api(fetchImpl) });
    assert.equal(d.action, "none");
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  });

  it("makes no API call for a first deploy and leaves cleanup to OpenTofu", async () => {
    const { fetchImpl, calls } = standInCloudflare({ live: "absent" });
    const d = await recoverFromFailedApply({ previous: NO_PREVIOUS_WORKER_VERSION, ...api(fetchImpl) });
    assert.equal(d.action, "cleanup");
    assert.equal(calls.length, 0);
  });
});

describe("runApplyFailureRecoveryCli", () => {
  it("writes the action file only after a confirmed rollback", async () => {
    const dir = mkdtempTracked("apply-recovery-");
    try {
      fs.writeFileSync(path.join(dir, "prev"), `${PREVIOUS}\n`);
      const { fetchImpl } = standInCloudflare({ live: NEW });
      const code = await runApplyFailureRecoveryCli([path.join(dir, "prev"), path.join(dir, "action")], api(fetchImpl));
      assert.equal(code, 0);
      assert.equal(fs.readFileSync(path.join(dir, "action"), "utf8"), "rollback\n");
    } finally {
      rmTracked(dir);
    }
  });

  it("writes no action file when the live state cannot be read", async () => {
    const dir = mkdtempTracked("apply-recovery-");
    try {
      fs.writeFileSync(path.join(dir, "prev"), `${PREVIOUS}\n`);
      const { fetchImpl } = standInCloudflare({ live: NEW, listStatus: 500 });
      await assert.rejects(runApplyFailureRecoveryCli([path.join(dir, "prev"), path.join(dir, "action")], api(fetchImpl)));
      assert.equal(fs.existsSync(path.join(dir, "action")), false);
    } finally {
      rmTracked(dir);
    }
  });

  it("prints usage and fails without its arguments", async () => {
    assert.equal(await runApplyFailureRecoveryCli([], { accountId: ACCOUNT, apiToken: "t", scriptName: SCRIPT }), 1);
  });
});

describe("deploy workflow: recovery after a failed apply", () => {
  const yaml = fs.readFileSync(DEPLOY_WORKFLOW_PATH, "utf8");
  const stepName = "Recover from a failed apply";

  it("runs only when the apply step itself failed", () => {
    const start = yaml.indexOf(`- name: ${stepName}`);
    assert.notEqual(start, -1, "missing recovery step");
    const block = yaml.slice(start, yaml.indexOf("- name:", start + 10));
    assert.match(block, /if: failure\(\) && steps\.apply\.outcome == 'failure'/);
    assert.ok(start > yaml.indexOf("- name: OpenTofu apply production plan"), "recovery must come after apply");
  });

  it("keeps the smoke rollback for successful applies only, so the two never both run", () => {
    const start = yaml.indexOf("- name: Roll back Worker on smoke or recheck failure");
    const block = yaml.slice(start, yaml.indexOf("\n", yaml.indexOf("if:", start)));
    assert.match(block, /steps\.apply\.outcome == 'success'/);
  });

  /**
   * Run the step's real shell body with a stand-in `doppler` that runs the command
   * after `--`, a stand-in `node` that writes the chosen action, and a stand-in
   * `bash` that records the cleanup call (end to end for the step's branching).
   *
   * @param {string} action
   */
  function runStep(action, name = stepName) {
    const dir = mkdtempTracked("apply-recovery-step-");
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(
      path.join(bin, "doppler"),
      `#!/bin/sh\necho "doppler $*" >> "${log}"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(bin, "node"),
      `#!/bin/sh\necho "node $*" >> "${log}"\nfor a in "$@"; do case "$a" in --*) ;; *) last="$a" ;; esac; done\nprintf '%s\\n' "${action}" > "$last"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(bin, "bash-stub"), `#!/bin/sh\necho "bash $*" >> "${log}"\n`, { mode: 0o755 });
    const body = workflowStepRun(yaml, name).replace(/\bbash scripts\//g, "bash-stub scripts/");
    const r = spawnSync("/bin/bash", ["-eo", "pipefail", "-c", body], {
      cwd: dir,
      env: { PATH: `${bin}:/usr/bin:/bin`, DOPPLER_TOKEN: "stand-in" },
      encoding: "utf8",
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
    rmTracked(dir);
    return { status: r.status, calls, stderr: r.stderr };
  }

  it("runs the first-deploy cleanup when the module chooses cleanup", () => {
    const r = runStep("cleanup");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.calls, /node scripts\/apply-failure-recovery\.mjs \.previous-worker-version \.apply-recovery-action/);
    assert.match(r.calls, /bash scripts\/run-infra-first-deploy-cleanup\.sh \.previous-worker-version/);
  });

  for (const action of ["none", "rollback"]) {
    it(`runs no OpenTofu cleanup when the module chooses ${action}`, () => {
      const r = runStep(action);
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.calls, /run-infra-first-deploy-cleanup/);
    });
  }

  it("fails on an unknown action", () => {
    const r = runStep("guess");
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.calls, /run-infra-first-deploy-cleanup/);
  });
});

describe("deploy workflow: manual recovery paths check the result and restore on failure", () => {
  const yaml = fs.readFileSync(DEPLOY_WORKFLOW_PATH, "utf8");

  /** @param {string} jobId */
  function job(jobId) {
    const start = yaml.indexOf(`\n  ${jobId}:\n`);
    assert.notEqual(start, -1, `missing job ${jobId}`);
    const rest = yaml.slice(start + 1);
    const next = rest.slice(1).search(/\n  [A-Za-z0-9_]+:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  /** @param {string} block @param {string} name */
  function stepIf(block, name) {
    const start = block.indexOf(`- name: ${name}`);
    assert.notEqual(start, -1, `missing step ${name}`);
    const m = /\n\s+if: (.*)\n/.exec(block.slice(start, block.indexOf("run:", start)));
    return m ? m[1] : "";
  }

  /** Same stand-ins as above, for any named step. */
  function runNamedStep(name, action) {
    const dir = mkdtempTracked("manual-recovery-step-");
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(path.join(bin, "doppler"), `#!/bin/sh\necho "doppler $*" >> "${log}"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\necho "node $*" >> "${log}"\nfor a in "$@"; do case "$a" in --*) ;; *) last="$a" ;; esac; done\nprintf '%s\\n' "${action}" > "$last"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "bash-stub"), `#!/bin/sh\necho "bash $*" >> "${log}"\n`, { mode: 0o755 });
    const body = workflowStepRun(yaml, name).replace(/\bbash scripts\//g, "bash-stub scripts/");
    const r = spawnSync("/bin/bash", ["-eo", "pipefail", "-c", body], { cwd: dir, env: { PATH: `${bin}:/usr/bin:/bin`, DOPPLER_TOKEN: "stand-in" }, encoding: "utf8" });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
    rmTracked(dir);
    return { status: r.status, calls };
  }

  it("Worker rollback: captures first, checks after, restores on a failed rollback or check", () => {
    const rb = job("rollback");
    const capture = rb.indexOf("- name: Capture live Worker version before rollback");
    const op = rb.indexOf("- name: Roll back Worker\n");
    const check = rb.indexOf("- name: Production check after rollback");
    const restore = rb.indexOf("- name: Restore the pre-rollback version on a failed rollback or check");
    assert.ok(capture !== -1 && capture < op && op < check && check < restore, "capture, rollback, check, restore in that order");
    assert.match(rb, /check-production-site\.mjs https:\/\/queerglobal\.grandkru\.com --any-revision/);
    assert.equal(
      stepIf(rb, "Restore the pre-rollback version on a failed rollback or check"),
      "failure() && (steps.operation.outcome == 'failure' || steps.check.outcome == 'failure')",
    );
  });

  it("Worker rollback: refuses to start when there is no Worker to roll back", () => {
    const r = runNamedStep("Capture live Worker version before rollback", "__NO_PREVIOUS_WORKER__");
    assert.notEqual(r.status, 0);
    assert.match(r.calls, /capture-worker-version\.mjs \.pre-operation-version --allow-split/);
  });

  it("Worker rollback: restore never runs the OpenTofu cleanup", () => {
    assert.equal(runNamedStep("Restore the pre-rollback version on a failed rollback or check", "rollback").status, 0);
    const r = runNamedStep("Restore the pre-rollback version on a failed rollback or check", "cleanup");
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.calls, /run-infra-first-deploy-cleanup/);
  });

  it("release redeploy: captures before plan and restores on a failed apply or smoke test, not on Activism", () => {
    const rd = job("redeploy_release_tag");
    const capture = rd.indexOf("- name: Capture live Worker version before redeploy");
    assert.ok(capture !== -1 && capture < rd.indexOf("- name: OpenTofu plan from release tag"), "capture before plan");
    const name = "Restore the pre-redeploy version on a failed redeploy";
    assert.ok(rd.indexOf(`- name: ${name}`) > rd.indexOf("- name: Production smoke test after redeploy"));
    const cond = stepIf(rd, name);
    assert.match(cond, /steps\.redeploy_capture\.outcome == 'success'/);
    assert.match(cond, /steps\.redeploy_apply\.outcome == 'failure'/);
    assert.match(cond, /steps\.redeploy_smoke\.outcome == 'failure'/);
    assert.doesNotMatch(cond, /activism/i);
  });

  it("release redeploy: restore runs the first-deploy cleanup only for cleanup", () => {
    const name = "Restore the pre-redeploy version on a failed redeploy";
    assert.match(runNamedStep(name, "cleanup").calls, /run-infra-first-deploy-cleanup\.sh \.pre-operation-version/);
    assert.doesNotMatch(runNamedStep(name, "rollback").calls, /run-infra-first-deploy-cleanup/);
    assert.notEqual(runNamedStep(name, "guess").status, 0);
  });
});
