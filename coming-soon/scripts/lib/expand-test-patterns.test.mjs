import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { DEFAULT_TEST_FILES, expandTestPatterns } from "../run-node-tests.mjs";

describe("expandTestPatterns", () => {
  it("expands dir/*.test.mjs without a shell, sorted, files only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "expand-"));
    try {
      fs.mkdirSync(path.join(dir, "s"));
      for (const f of ["b.test.mjs", "a.test.mjs", "c.mjs", "x.test.mjs.bak"]) fs.writeFileSync(path.join(dir, "s", f), "");
      fs.mkdirSync(path.join(dir, "s", "d.test.mjs"));
      assert.deepEqual(expandTestPatterns(["s/*.test.mjs"], dir), ["s/a.test.mjs", "s/b.test.mjs"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes plain paths through and skips missing directories", () => {
    assert.deepEqual(expandTestPatterns(["one.test.mjs", "nope/*.test.mjs"], os.tmpdir()), ["one.test.mjs"]);
  });

  it("finds this project's own test files with the default patterns", () => {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
    const files = expandTestPatterns(DEFAULT_TEST_FILES, root);
    assert.ok(files.includes("scripts/lib/expand-test-patterns.test.mjs"));
    assert.ok(files.length > 20);
  });
});
