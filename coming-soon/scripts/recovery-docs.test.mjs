/**
 * Recovery docs must point operators at files and directories that exist, so the
 * procedure runs as written (GKT-2188 review: wrong workflow name, Makefile location).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const COMING_SOON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(COMING_SOON, "..");

/** @param {string} rel */
const read = (rel) => fs.readFileSync(path.join(COMING_SOON, rel), "utf8");

describe("recovery docs", () => {
  it("every workflow file the infra README names exists at the repository root", () => {
    const names = read("infra/README.md").match(/\.github\/workflows\/[\w.-]+\.ya?ml/g) ?? [];
    assert.ok(names.length > 0, "infra README names the deploy workflow");
    for (const name of names) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, name)), `${name} does not exist`);
    }
  });

  it("runs the Makefile target from coming-soon/, where the Makefile is", () => {
    const doc = read("infra/bootstrap/README.md");
    assert.ok(fs.existsSync(path.join(COMING_SOON, "Makefile")));
    assert.doesNotMatch(doc, /From the repo root/);
    assert.match(doc, /```bash\ncd coming-soon\nmake rotate-doppler-github-token\n```/);
  });

  it("runs every state import against the bootstrap stack", () => {
    const doc = read("infra/bootstrap/README.md");
    const imports = doc.split("\n").filter((line) => /^tofu\b.*\bimport\b/.test(line));
    assert.ok(imports.length > 0);
    for (const line of imports) {
      assert.match(line, /^tofu -chdir=infra\/bootstrap import /, line);
    }
    assert.ok(fs.existsSync(path.join(COMING_SOON, "infra", "bootstrap")));
  });
});
