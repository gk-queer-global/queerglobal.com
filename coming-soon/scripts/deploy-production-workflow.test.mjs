import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { mkdtempTracked, rmTracked } from "./test-helpers/test-temp.mjs";
import { workflowStepRun } from "./test-helpers/workflow-step.mjs";
import { DEPLOY_WORKFLOW_PATH } from "./lib/workflow-paths.mjs";

const workflowPath = DEPLOY_WORKFLOW_PATH;

/**
 * @param {string} yaml
 * @param {string} jobId
 * @returns {string}
 */
function extractJobBlock(yaml, jobId) {
  const lines = yaml.split("\n");
  const startIdx = lines.findIndex((line) => line === `  ${jobId}:`);
  assert.notEqual(startIdx, -1, `missing job ${jobId}`);
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_]+:/.test(lines[i] ?? "")) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join("\n");
}

/**
 * @param {string} jobBlock
 * @returns {number[]}
 */
function stepLineNumbers(jobBlock) {
  const lines = jobBlock.split("\n");
  /** @type {number[]} */
  const indexes = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]?.trim().startsWith("- name:")) {
      indexes.push(i);
    }
  }
  return indexes;
}

/**
 * @param {string} jobBlock
 * @param {string} stepName
 * @returns {number}
 */
function stepIndex(jobBlock, stepName) {
  const needle = `- name: ${stepName}`;
  const idx = jobBlock.indexOf(needle);
  assert.notEqual(idx, -1, `missing step ${stepName}`);
  const before = jobBlock.slice(0, idx);
  return before.split("\n").filter((line) => line.trim().startsWith("- name:")).length - 1;
}

describe("deploy-production redeploy_release_tag job", () => {
  const yaml = fs.readFileSync(workflowPath, "utf8");
  const job = extractJobBlock(yaml, "redeploy_release_tag");

  it("runs validate-release-tag after checkout and npm ci so the script exists on the runner", () => {
    const validateIdx = stepIndex(job, "Validate release tag prefix");
    const checkoutIdx = stepIndex(job, "Checkout");
    const npmIdx = stepIndex(job, "Install dependencies");
    assert.ok(checkoutIdx < validateIdx, "validate must run after initial checkout");
    assert.ok(npmIdx < validateIdx, "validate must run after npm ci");
  });

  it("verifies the production environment before the release checkout cleans node_modules", () => {
    const verifyIdx = stepIndex(job, "Verify production environment is protected");
    const tagCheckoutIdx = stepIndex(job, "Checkout verified release commit");
    const firstInstallIdx = stepIndex(job, "Install dependencies");
    assert.ok(firstInstallIdx < verifyIdx, "verifier needs installed dependencies");
    assert.ok(verifyIdx < tagCheckoutIdx, "verifier must run before the second checkout");
  });

  it("reinstalls dependencies right after the release checkout, before any node step", () => {
    const tagCheckoutIdx = stepIndex(job, "Checkout verified release commit");
    const reinstallIdx = stepIndex(job, "Install dependencies for the verified release");
    assert.equal(reinstallIdx, tagCheckoutIdx + 1);
    const steps = job.split(/\n(?=      - name: )/).slice(1);
    for (const step of steps.slice(tagCheckoutIdx + 2)) {
      if (/\bnode scripts\//.test(step) || /scripts\/run-infra-tofu/.test(step)) {
        return;
      }
    }
    assert.fail("expected a node or tofu step after the reinstall");
  });

  it("checks out the release tag only after validation", () => {
    const validateIdx = stepIndex(job, "Validate release tag prefix");
    const verifyIdx = stepIndex(job, "Verify release tag commit is on main");
    const tagCheckoutIdx = stepIndex(job, "Checkout verified release commit");
    assert.ok(validateIdx < verifyIdx, "git verify must follow prefix validation");
    assert.ok(verifyIdx < tagCheckoutIdx, "verified commit checkout must follow git verify");
  });
});

describe("deploy-production deploy job secrets and cleanup", () => {
  const yaml = fs.readFileSync(workflowPath, "utf8");
  const deploy = extractJobBlock(yaml, "deploy");
  const tagRelease = extractJobBlock(yaml, "tag_release");

  it("never persists checkout credentials in any job", () => {
    assert.doesNotMatch(yaml, /persist-credentials: true/);
    const checkouts = yaml.match(/uses: actions\/checkout@/g) ?? [];
    const notPersisted = yaml.match(/persist-credentials: false/g) ?? [];
    assert.equal(notPersisted.length, checkouts.length, "every checkout sets persist-credentials: false");
  });

  it("gives the Doppler token only to the steps that call doppler", () => {
    const steps = yaml.split(/\n(?=      - name: )/);
    for (const stepText of steps) {
      const usesDoppler = /doppler run/.test(stepText);
      const hasToken = /DOPPLER_TOKEN: \$\{\{ secrets\.DOPPLER_TOKEN \}\}/.test(stepText);
      if (!stepText.startsWith("      - name: ")) {
        assert.equal(hasToken, false, "no job-level DOPPLER_TOKEN");
        continue;
      }
      assert.equal(hasToken, usesDoppler, stepText.split("\n")[0]);
    }
  });

  it("keeps write access out of the deploy job", () => {
    assert.match(deploy, /permissions:\n\s+contents: read\n\s+actions: read/);
    assert.doesNotMatch(deploy, /contents: write/);
    assert.doesNotMatch(deploy, /git push/);
  });

  it("pushes the release tag from a separate job that only has contents: write and no Doppler token", () => {
    assert.match(tagRelease, /needs: deploy/);
    assert.match(tagRelease, /permissions:\n\s+contents: write\n\s+steps:/);
    assert.doesNotMatch(tagRelease, /DOPPLER_TOKEN|npm ci/);
    assert.match(tagRelease, /run: bash scripts\/push-release-tag\.sh/);
    assert.doesNotMatch(tagRelease, /x-access-token/);
  });

  it("runs cleanup only for the exact first-deploy marker and passes the marker file to the script", () => {
    assert.match(deploy, /if \[ "\$PREVIOUS" = "__NO_PREVIOUS_WORKER__" \]; then/);
    assert.match(deploy, /bash scripts\/run-infra-first-deploy-cleanup\.sh \.previous-worker-version/);
    assert.doesNotMatch(deploy, /First-deploy break-glass destroy/);
    assert.doesNotMatch(deploy, /2>\/dev\/null \|\| true\)/, "a missing version file must fail the step, not trigger cleanup");
  });
});

describe("deploy-production manual jobs and gating", () => {
  const yaml = fs.readFileSync(workflowPath, "utf8");

  it("runs tests before manual Worker rollback", () => {
    const rollback = extractJobBlock(yaml, "rollback");
    assert.match(rollback, /needs: \[dispatch_mode, test_on_worker_rollback\]/);
  });

  it("gates both recovery jobs on the single dispatch mode, not on the raw inputs", () => {
    for (const jobId of ["test_on_worker_rollback", "rollback", "redeploy_release_tag"]) {
      const job = extractJobBlock(yaml, jobId);
      assert.match(job, /needs: (?:dispatch_mode|\[dispatch_mode, )/, `${jobId} needs dispatch_mode`);
      assert.match(job, /needs\.dispatch_mode\.outputs\.mode == '/, `${jobId} reads the mode`);
      assert.doesNotMatch(job.split("steps:")[0], /inputs\.rollback_/, `${jobId} if: must not read raw inputs`);
    }
    assert.match(extractJobBlock(yaml, "rollback"), /mode == 'worker_rollback'/);
    assert.match(extractJobBlock(yaml, "test_on_worker_rollback"), /mode == 'worker_rollback'/);
    assert.match(extractJobBlock(yaml, "redeploy_release_tag"), /mode == 'release_tag'/);
  });

  it("gives the dispatch_mode job no token permissions, no checkout and no secrets", () => {
    const job = extractJobBlock(yaml, "dispatch_mode");
    assert.match(job, /permissions: \{\}/);
    assert.doesNotMatch(job, /actions\/checkout|secrets\./);
  });

  describe("dispatch_mode step", () => {
    const body = workflowStepRun(yaml, "Choose exactly one recovery path");

    /**
     * @param {string} versionId
     * @param {string} releaseTag
     * @returns {{ status: number | null, stderr: string, output: string }}
     */
    function runMode(versionId, releaseTag) {
      const dir = mkdtempTracked("dispatch-mode-");
      const outputFile = path.join(dir, "github_output");
      fs.writeFileSync(outputFile, "");
      const r = spawnSync("bash", ["-euo", "pipefail", "-c", body], {
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: outputFile,
          ROLLBACK_VERSION_ID: versionId,
          ROLLBACK_RELEASE_TAG: releaseTag,
        },
        encoding: "utf8",
      });
      return { status: r.status, stderr: r.stderr, output: fs.readFileSync(outputFile, "utf8") };
    }

    it("refuses both inputs together and sets no mode, so neither recovery job runs", () => {
      const r = runMode("0f2b5c1e-0000-4000-8000-000000000000", "release/2026-12-14-abcdef0");
      assert.equal(r.status, 1);
      assert.match(r.stderr, /not both/);
      assert.equal(r.output, "");
    });

    it("refuses a dispatch with neither input", () => {
      const r = runMode("", "");
      assert.equal(r.status, 1);
      assert.equal(r.output, "");
    });

    it("chooses the Worker rollback for a version id alone", () => {
      const r = runMode("0f2b5c1e-0000-4000-8000-000000000000", "");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.output, "mode=worker_rollback\n");
    });

    it("chooses the release-tag redeploy for a tag alone", () => {
      const r = runMode("", "release/2026-12-14-abcdef0");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.output, "mode=release_tag\n");
    });

    it("treats input text as data, never as shell", () => {
      const marker = path.join(mkdtempTracked("dispatch-mode-inject-"), "pwned");
      const r = runMode(`$(touch ${marker})`, "");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(fs.existsSync(marker), false);
    });
  });

  it("runs the release commit's own tests after checking it out and before plan", () => {
    const redeploy = extractJobBlock(yaml, "redeploy_release_tag");
    const installIdx = stepIndex(redeploy, "Install dependencies for the verified release");
    const testIdx = stepIndex(redeploy, "Run the release's tests");
    const tofuIdx = stepIndex(redeploy, "Run the release's OpenTofu mock tests");
    const planIdx = stepIndex(redeploy, "OpenTofu plan from release tag");
    assert.ok(installIdx >= 0 && installIdx < testIdx && testIdx < tofuIdx && tofuIdx < planIdx, "tests run on the release checkout, before plan");
    assert.equal(workflowStepRun(yaml, "Run the release's tests"), "npm test");
    const tofu = workflowStepRun(yaml, "Run the release's OpenTofu mock tests");
    assert.match(tofu, /tofu -chdir=infra test/);
    assert.match(tofu, /tofu -chdir=infra\/bootstrap test/);
    assert.match(tofu, /rm -rf infra\/\.terraform infra\/bootstrap\/\.terraform/);
    assert.doesNotMatch(yaml, /Skips the push test job/);
  });

  it("verifies the release tag commit is on main before checking the tag out", () => {
    const redeploy = extractJobBlock(yaml, "redeploy_release_tag");
    const verifyIdx = stepIndex(redeploy, "Verify release tag commit is on main");
    const tagCheckoutIdx = stepIndex(redeploy, "Checkout verified release commit");
    assert.ok(verifyIdx >= 0 && verifyIdx < tagCheckoutIdx, "tag must be verified before it is checked out");
    assert.match(redeploy, /node scripts\/validate-release-tag\.mjs --verify-on-main "\$ROLLBACK_RELEASE_TAG"/);
    assert.match(redeploy, /fetch-depth: 0/);
  });

  it("checks out the verified commit sha instead of the tag ref", () => {
    const redeploy = extractJobBlock(yaml, "redeploy_release_tag");
    assert.match(redeploy, /VERIFIED_SHA="\$\(node scripts\/validate-release-tag\.mjs --verify-on-main "\$ROLLBACK_RELEASE_TAG"\)"/);
    assert.match(redeploy, /VERIFIED_RELEASE_SHA=\$VERIFIED_SHA/);
    assert.match(redeploy, /ref: \$\{\{ env\.VERIFIED_RELEASE_SHA \}\}/);
    assert.doesNotMatch(redeploy, /ref: refs\/tags\/\$\{\{ inputs\.rollback_release_tag \}\}/);
  });

  it("sets VERIFIED_RELEASE_SHA only when the tag check printed a full commit sha", () => {
    const body = workflowStepRun(yaml, "Verify release tag commit is on main");
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const cases = [
      { printed: "", exit: 0, ok: false },
      { printed: "not-a-sha", exit: 0, ok: false },
      { printed: sha.slice(0, 39), exit: 0, ok: false },
      { printed: sha, exit: 1, ok: false },
      { printed: sha, exit: 0, ok: true },
    ];
    for (const c of cases) {
      const work = mkdtempTracked("verify-step-");
      try {
        const bin = path.join(work, "bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\nprintf '%s\\n' '${c.printed}'\nexit ${c.exit}\n`, { mode: 0o755 });
        const githubEnv = path.join(work, "github_env");
        fs.writeFileSync(githubEnv, "");
        const r = spawnSync("bash", ["-e", "-c", body], {
          env: { PATH: `${bin}:/usr/bin:/bin`, GITHUB_ENV: githubEnv, ROLLBACK_RELEASE_TAG: `release/1-${sha}` },
          encoding: "utf8",
        });
        const written = fs.readFileSync(githubEnv, "utf8");
        if (c.ok) {
          assert.equal(r.status, 0, r.stderr);
          assert.equal(written, `VERIFIED_RELEASE_SHA=${sha}\n`);
        } else {
          assert.notEqual(r.status, 0, `printed ${JSON.stringify(c.printed)} exit ${c.exit} must refuse`);
          assert.equal(written, "", `printed ${JSON.stringify(c.printed)} must not set VERIFIED_RELEASE_SHA`);
        }
      } finally {
        rmTracked(work);
      }
    }
  });

  it("plans before applying infra in deploy and redeploy jobs", () => {
    const deploy = extractJobBlock(yaml, "deploy");
    const redeploy = extractJobBlock(yaml, "redeploy_release_tag");
    assert.match(deploy, /run-infra-tofu-plan\.sh/);
    assert.match(deploy, /run-infra-tofu-apply\.sh/);
    assert.match(redeploy, /run-infra-tofu-plan\.sh/);
    assert.match(redeploy, /run-infra-tofu-apply\.sh/);
  });
});

describe("deploy-production jobs that verify the environment", () => {
  const yaml = fs.readFileSync(workflowPath, "utf8");

  for (const jobId of ["deploy", "rollback", "redeploy_release_tag"]) {
    it(`${jobId} grants actions: read for verify-production-environment.mjs`, () => {
      const job = extractJobBlock(yaml, jobId);
      assert.match(job, /actions: read/);
    });

    it(`${jobId} waits for the production environment approval`, () => {
      const job = extractJobBlock(yaml, jobId);
      assert.match(job, /^    environment: production$/m);
    });
  }
});

describe("Activism probe baseline in the deploy job (GKT-2188 review)", () => {
  const yaml = fs.readFileSync(DEPLOY_WORKFLOW_PATH, "utf8");

  it("records the Activism baseline before plan and apply", () => {
    const baseline = yaml.indexOf("check-activism-unchanged.mjs --baseline .activism-baseline");
    assert.notEqual(baseline, -1, "baseline step missing");
    assert.ok(baseline < yaml.indexOf("- name: OpenTofu plan for production"), "baseline must come before the plan");
    assert.ok(baseline < yaml.indexOf("- name: OpenTofu apply production plan"), "baseline must come before apply");
  });

  it("the post-deploy recheck compares against that baseline", () => {
    assert.match(workflowStepRun(yaml, "Wait and recheck production (15 minutes)"), /check-activism-unchanged\.mjs --compare \.activism-baseline /);
  });
});

/**
 * The working directory a step in a job runs in, relative to the workspace: its own
 * `working-directory`, or the workflow default (`coming-soon`).
 *
 * @param {string} jobBlock
 * @param {string} stepName
 * @returns {string}
 */
function stepWorkingDirectory(jobBlock, stepName) {
  const lines = jobBlock.split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `missing step ${stepName}`);
  for (let i = start + 1; i < lines.length && !lines[i].trim().startsWith("- name:"); i += 1) {
    const m = /^\s+working-directory: (.+)$/.exec(lines[i]);
    if (m) return m[1].trim();
  }
  return "coming-soon";
}

describe("release-tag redeploy keeps recovery on the reviewed revision (GKT-2188 independent check)", () => {
  const yaml = fs.readFileSync(workflowPath, "utf8");
  const job = extractJobBlock(yaml, "redeploy_release_tag");
  const RELEASE_DIR = "release-checkout/coming-soon";
  const releaseSteps = [
    "Install dependencies for the verified release",
    "Run the release's tests",
    "Run the release's OpenTofu mock tests",
    "OpenTofu plan from release tag",
    "OpenTofu apply release tag plan",
  ];
  const trustedSteps = [
    "Verify production environment is protected",
    "Capture live Worker version before redeploy",
    "Production smoke test after redeploy",
    "Activism unchanged check after redeploy",
    "Restore the pre-redeploy version on a failed redeploy",
  ];

  it("checks the release out into its own folder, leaving the workflow checkout in place", () => {
    const checkout = job.slice(job.indexOf("- name: Checkout verified release commit"));
    const block = checkout.slice(0, checkout.indexOf("\n      - name:", 1));
    assert.match(block, /^\s+path: release-checkout$/m);
  });

  it("runs the release's install, tests, plan and apply in the release folder", () => {
    for (const name of releaseSteps) assert.equal(stepWorkingDirectory(job, name), RELEASE_DIR, name);
  });

  it("runs version capture, the smoke check, the Activism check and recovery from the workflow checkout", () => {
    for (const name of trustedSteps) assert.equal(stepWorkingDirectory(job, name), "coming-soon", name);
  });

  it("the smoke check expects the release's page revision through --public-dir", () => {
    const body = workflowStepRun(job, "Production smoke test after redeploy");
    const m = /--public-dir (\S+)/.exec(body);
    assert.ok(m, "smoke check has no --public-dir");
    assert.equal(path.posix.normalize(path.posix.join("coming-soon", m[1])), `${RELEASE_DIR}/public`);
  });

  it("an older tag with no recovery helpers can't change how a failed redeploy is undone (offline fixture)", () => {
    const workspace = mkdtempTracked("redeploy-workspace-");
    try {
      // Workflow checkout: the reviewed helper, standing in for apply-failure-recovery.mjs.
      const trusted = path.join(workspace, "coming-soon");
      fs.mkdirSync(path.join(trusted, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(trusted, "scripts", "apply-failure-recovery.mjs"),
        'import fs from "node:fs";\nfs.writeFileSync(process.argv[3], "rollback\\n");\n',
      );
      fs.writeFileSync(path.join(trusted, ".pre-operation-version"), "0f2b5c1e-0000-4000-8000-000000000000\n");
      // An older release tag: its checkout has no recovery helpers at all.
      const release = path.join(workspace, "release-checkout", "coming-soon");
      fs.mkdirSync(release, { recursive: true });
      fs.writeFileSync(path.join(release, ".pre-operation-version"), "0f2b5c1e-0000-4000-8000-000000000000\n");
      const bin = path.join(workspace, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "doppler"), '#!/usr/bin/env bash\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', {
        mode: 0o755,
      });
      const body = workflowStepRun(job, "Restore the pre-redeploy version on a failed redeploy");
      const run = (dir) =>
        spawnSync("bash", ["-e", "-c", body], {
          cwd: path.join(workspace, dir),
          env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, DOPPLER_TOKEN: "dp.st.fixture" },
          encoding: "utf8",
        });
      const r = run(stepWorkingDirectory(job, "Restore the pre-redeploy version on a failed redeploy"));
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Restore after failed redeploy: rollback/);
      // The same step run from the release folder would have no helper to run.
      assert.notEqual(run(RELEASE_DIR).status, 0, "fixture check: the older release really lacks the helper");
    } finally {
      rmTracked(workspace);
    }
  });
});
