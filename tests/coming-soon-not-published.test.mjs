// Run with: npm test
// The coming-soon Worker project (coming-soon/, GKT-2188) holds infra code,
// scripts and tests. It must never be copied into the root Pages upload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function stageSiteCommand() {
  const yaml = readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
  const line = yaml.split("\n").find((l) => /run: rsync /.test(l));
  assert.ok(line, "ci.yml has no rsync staging step");
  return line;
}

test("the Pages staging upload excludes coming-soon/", () => {
  assert.match(stageSiteCommand(), /--exclude=coming-soon(\s|$)/);
});

test("coming-soon/ is a separate project with its own package.json", () => {
  assert.ok(existsSync(path.join(repoRoot, "coming-soon/package.json")));
});

test("coming-soon workflows only run on coming-soon changes", () => {
  for (const name of ["coming-soon-ci.yml", "coming-soon-deploy-production.yml"]) {
    const yaml = readFileSync(path.join(repoRoot, ".github/workflows", name), "utf8");
    assert.match(yaml, /working-directory: coming-soon/, name);
    assert.match(yaml, /- "coming-soon\/\*\*"/, name);
  }
});
