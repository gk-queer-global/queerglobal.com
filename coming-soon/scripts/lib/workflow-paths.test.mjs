import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { DEPLOY_WORKFLOW_PATH, PROJECT_ROOT, REPOSITORY_ROOT } from "./workflow-paths.mjs";

describe("workflow paths", () => {
  it("puts the project in coming-soon/ under the repository root", () => {
    assert.equal(path.basename(PROJECT_ROOT), "coming-soon");
    assert.equal(path.dirname(PROJECT_ROOT), REPOSITORY_ROOT);
    assert.ok(fs.existsSync(path.join(PROJECT_ROOT, "package.json")));
  });

  it("finds the deploy workflow at the repository root", () => {
    assert.ok(fs.existsSync(DEPLOY_WORKFLOW_PATH), DEPLOY_WORKFLOW_PATH);
    const yaml = fs.readFileSync(DEPLOY_WORKFLOW_PATH, "utf8");
    assert.match(yaml, /working-directory: coming-soon/);
    assert.match(yaml, /- "coming-soon\/\*\*"/);
  });

  it("leaves no workflow inside the project, where GitHub would ignore it", () => {
    assert.equal(fs.existsSync(path.join(PROJECT_ROOT, ".github/workflows")), false);
  });
});
