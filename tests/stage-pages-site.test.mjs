import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isExcluded, listFiles, stagePagesSite } from "../scripts/stage-pages-site.mjs";
import { GATE_MARKERS, leakedFiles, missingMarkers } from "../scripts/verify-pages-bundle.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "qg-stage-src-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

test("isExcluded leaves out Functions source, tooling and dotfiles at any depth", () => {
  for (const path of [
    "functions/_middleware.js",
    "functions/_lib/login-throttle.js",
    "migrations/0001_login_failures.sql",
    "scripts/stage-pages-site.mjs",
    "tests/helpers/memory-d1.mjs",
    "package.json",
    ".github/workflows/ci.yml",
    "blog/.DS_Store",
    "assets/tests/x.png",
  ]) {
    assert.equal(isExcluded(path), true, path);
  }
});

test("isExcluded keeps public pages and assets", () => {
  for (const path of ["", "index.html", "blog/index.html", "assets/img/logo.png", "web19201.css", "functionsguide.html"]) {
    assert.equal(isExcluded(path), false, path);
  }
});

test("stagePagesSite copies only public files", () => {
  const src = tree({
    "index.html": "<h1>home</h1>",
    "blog/index.html": "blog",
    "functions/_middleware.js": "gate",
    "functions/_lib/login-throttle.js": "limit",
    "migrations/0001.sql": "sql",
    ".github/ci.yml": "ci",
    "package.json": "{}",
  });
  const out = join(mkdtempSync(join(tmpdir(), "qg-stage-out-")), "site");
  try {
    stagePagesSite(src, out);
    assert.deepEqual(listFiles(out), ["blog/index.html", "index.html"]);
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(join(out, ".."), { recursive: true, force: true });
  }
});

test("stagePagesSite refuses a destination inside the site root", () => {
  const src = tree({ "index.html": "x" });
  try {
    assert.throws(() => stagePagesSite(src, join(src, "out")), /must be outside the site root/);
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
});

test("staging this repo ships no Functions source and keeps the home page", () => {
  const out = join(mkdtempSync(join(tmpdir(), "qg-stage-repo-")), "site");
  try {
    const files = listFiles(stagePagesSite(REPO_ROOT, out));
    assert.ok(files.includes("index.html"));
    assert.deepEqual(leakedFiles(files), []);
    assert.ok(!files.some((file) => file.startsWith("functions/")), "functions/ was copied");
  } finally {
    rmSync(join(out, ".."), { recursive: true, force: true });
  }
});

test("leakedFiles names Functions source and excluded files", () => {
  assert.deepEqual(
    leakedFiles(["index.html", "functions/_lib/login-throttle.js", "nested/_middleware.js", "migrations/a.sql"]),
    ["functions/_lib/login-throttle.js", "nested/_middleware.js", "migrations/a.sql"],
  );
});

test("missingMarkers passes a bundle with the gate and fails one without it", () => {
  assert.deepEqual(missingMarkers(Object.values(GATE_MARKERS).join(" ")), []);
  assert.deepEqual(missingMarkers("export default { fetch() {} }"), Object.keys(GATE_MARKERS));
});
