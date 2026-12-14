import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { mkdtempTracked } from "./test-helpers/test-temp.mjs";

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ status: number | null, stdout: string, stderr: string }}
 */
function runRestore(args, env) {
  const result = spawnSync("bash", ["scripts/bootstrap-state-restore.sh", ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    stderr: result.stderr ?? "",
  };
}

/**
 * Writes a fake `doppler` executable into a fresh directory and returns that directory.
 * @param {string} body shell body run for every doppler invocation
 * @returns {string}
 */
function dopplerStub(body) {
  const bin = mkdtempTracked("bootstrap-restore-bin-");
  const file = path.join(bin, "doppler");
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return bin;
}

/** @param {string} dir */
function leftovers(dir) {
  return fs.readdirSync(dir).filter((name) => name.startsWith(".terraform.tfstate.restore"));
}

describe("bootstrap-state-restore.sh", () => {
  it("fails closed when Doppler project is missing and not first run", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    const result = runRestore([dir], {
      TF_VAR_doppler_project: "",
      BOOTSTRAP_FIRST_RUN: "",
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /TF_VAR_doppler_project is required/);
  });

  it("allows missing project when BOOTSTRAP_FIRST_RUN=1", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    const result = runRestore([dir], {
      TF_VAR_doppler_project: "",
      BOOTSTRAP_FIRST_RUN: "1",
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /BOOTSTRAP_FIRST_RUN=1/);
  });

  it("fails closed when doppler CLI is missing and not first run", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    const result = runRestore([dir], {
      TF_VAR_doppler_project: "queerglobal",
      BOOTSTRAP_FIRST_RUN: "",
      PATH: "/usr/bin:/bin",
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /doppler CLI is required/);
  });

  it("skips when local state already exists", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    fs.writeFileSync(path.join(dir, "terraform.tfstate"), "{}");
    const result = runRestore([dir], { TF_VAR_doppler_project: "" });
    assert.equal(result.status, 0);
  });
  it("first run continues without state only when Doppler reports the secret missing", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    const bin = dopplerStub(
      'echo "Doppler Error: Could not find requested secret: BOOTSTRAP_STATE_ENCRYPTED" >&2; exit 1',
    );
    const result = runRestore([dir], {
      TF_VAR_doppler_project: "queerglobal",
      BOOTSTRAP_FIRST_RUN: "1",
      PATH: `${bin}:${process.env.PATH}`,
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Doppler reports no BOOTSTRAP_STATE_ENCRYPTED/);
    assert.equal(fs.existsSync(path.join(dir, "terraform.tfstate")), false);
    assert.deepEqual(leftovers(dir), []);
  });

  for (const [label, body] of [
    ["an auth failure", 'echo "Doppler Error: Unauthorized" >&2; exit 1'],
    ["a network failure", 'echo "Doppler Error: Unable to fetch secrets: dial tcp: i/o timeout" >&2; exit 1'],
    ["a failure with no message", "exit 1"],
  ]) {
    it(`first run stops on ${label} instead of starting from empty state`, () => {
      const dir = mkdtempTracked("bootstrap-restore-");
      const result = runRestore([dir], {
        TF_VAR_doppler_project: "queerglobal",
        BOOTSTRAP_FIRST_RUN: "1",
        PATH: `${dopplerStub(body)}:${process.env.PATH}`,
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Failed to restore BOOTSTRAP_STATE_ENCRYPTED/);
      assert.match(result.stderr, /this was a different error, so the run stops/);
      assert.equal(fs.existsSync(path.join(dir, "terraform.tfstate")), false);
      assert.deepEqual(leftovers(dir), []);
    });
  }

  it("does not treat a missing secret as safe outside a first run", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    const bin = dopplerStub(
      'echo "Doppler Error: Could not find requested secret: BOOTSTRAP_STATE_ENCRYPTED" >&2; exit 1',
    );
    const result = runRestore([dir], {
      TF_VAR_doppler_project: "queerglobal",
      BOOTSTRAP_FIRST_RUN: "",
      PATH: `${bin}:${process.env.PATH}`,
    });
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(path.join(dir, "terraform.tfstate")), false);
  });

  it("installs a complete download as the state file and leaves no temporary files", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    const bin = dopplerStub("printf '%s' '{\"encrypted\":\"stand-in\"}'");
    const result = runRestore([dir], {
      TF_VAR_doppler_project: "queerglobal",
      BOOTSTRAP_FIRST_RUN: "",
      PATH: `${bin}:${process.env.PATH}`,
    });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(path.join(dir, "terraform.tfstate"), "utf8"), '{"encrypted":"stand-in"}');
    assert.deepEqual(leftovers(dir), []);
  });

  it("never leaves a partial state file when the download is cut off", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    const bin = dopplerStub("printf '%s' '{\"encrypted\":\"par'; exit 137");
    const result = runRestore([dir], {
      TF_VAR_doppler_project: "queerglobal",
      BOOTSTRAP_FIRST_RUN: "",
      PATH: `${bin}:${process.env.PATH}`,
    });
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(path.join(dir, "terraform.tfstate")), false);
    assert.deepEqual(leftovers(dir), []);
  });

  it("rejects an empty backup instead of installing an empty state file", () => {
    const dir = mkdtempTracked("bootstrap-restore-");
    const result = runRestore([dir], {
      TF_VAR_doppler_project: "queerglobal",
      BOOTSTRAP_FIRST_RUN: "1",
      PATH: `${dopplerStub("exit 0")}:${process.env.PATH}`,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /the secret is empty/);
    assert.equal(fs.existsSync(path.join(dir, "terraform.tfstate")), false);
  });
});
