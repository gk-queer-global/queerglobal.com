import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { mkdtempTracked } from "./test-helpers/test-temp.mjs";

const STUB = path.resolve("scripts/test-helpers/doppler-isolated-stub.sh");
const E2E = fs.readFileSync("scripts/bootstrap-first-apply-e2e.sh", "utf8");

/**
 * Runs bootstrap-tofu-init.sh the way the smoke test does, with the Doppler stand-in
 * and a no-op tofu first on PATH.
 */
function runInitWithStub() {
  const work = mkdtempTracked("doppler-isolation-");
  const bin = path.join(work, "bin");
  fs.mkdirSync(bin);
  fs.copyFileSync(STUB, path.join(bin, "doppler"));
  fs.chmodSync(path.join(bin, "doppler"), 0o755);
  fs.writeFileSync(path.join(bin, "tofu"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const bootstrap = path.join(work, "bootstrap");
  fs.mkdirSync(bootstrap);
  const log = path.join(work, "doppler-calls.log");
  const r = spawnSync("bash", ["scripts/bootstrap-tofu-init.sh", bootstrap], {
    env: {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: work,
      DOPPLER_CONFIG_DIR: path.join(work, "doppler-config"),
      DOPPLER_STUB_LOG: log,
      BOOTSTRAP_FIRST_RUN: "1",
    },
    encoding: "utf8",
  });
  return { r, log: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "", bootstrap };
}

describe("bootstrap smoke test never reaches the real Doppler (GKT-2188 review)", () => {
  it("the init reloads the committed project, so the restore really calls doppler", () => {
    const { r, log, bootstrap } = runInitWithStub();
    assert.equal(r.status, 0, r.stderr);
    assert.match(log, /^secrets get BOOTSTRAP_STATE_ENCRYPTED --plain -p \S+ -c bootstrap$/m, "the stand-in answered the restore");
    assert.match(r.stderr, /Doppler reports no BOOTSTRAP_STATE_ENCRYPTED/);
    assert.equal(fs.existsSync(path.join(bootstrap, "terraform.tfstate")), false);
  });

  it("the stand-in refuses any call it does not model", () => {
    const work = mkdtempTracked("doppler-stub-");
    const r = spawnSync("bash", [STUB, "run", "--", "env"], {
      env: { PATH: "/usr/bin:/bin", DOPPLER_STUB_LOG: path.join(work, "log") },
      encoding: "utf8",
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unexpected call: run -- env/);
  });

  it("the smoke test puts the stand-in first on PATH before the init, with no token", () => {
    const init = E2E.indexOf('bash "$root/scripts/bootstrap-tofu-init.sh"');
    assert.notEqual(init, -1);
    for (const needle of [
      'export PATH="$stub_bin:$PATH"',
      'unset DOPPLER_TOKEN',
      'export DOPPLER_CONFIG_DIR=',
      'test "$(command -v doppler)" = "$stub_bin/doppler"',
    ]) {
      const at = E2E.indexOf(needle);
      assert.ok(at !== -1 && at < init, `${needle} must come before the init`);
    }
    assert.doesNotMatch(E2E, /TF_VAR_doppler_project="" bash/, "the old, insufficient guard is gone");
  });
});
