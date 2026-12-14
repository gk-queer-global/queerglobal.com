/**
 * Guards for "asset-only changes have no deployment trigger" (GKT-2188 review).
 *
 * Sourced: cloudflare/terraform-provider-cloudflare v5.28.0 (commit fa63eba),
 * internal/services/workers_script/schema.go gives `assets.asset_manifest_sha256`
 * the plan modifier ComputeSHA256HashOfAssetManifest. At plan time it walks
 * `assets.directory` (assets.go getAssetManifest) and hashes every file's content
 * (custom.go calculateFileHash, sha256 of the bytes). So an HTML or CSS change in
 * public/ changes the planned value and the Worker is updated, even when
 * worker.mjs is unchanged. These tests keep the three things that rely on: the
 * provider version, the assets directory, and the page revision the smoke check
 * reads (which changes with every file in public/).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { computeSiteRevision } from "./lib/site-revision.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Oldest provider release checked to hash the asset manifest at plan time. */
const MIN_PROVIDER = [5, 28, 0];

/** @param {string} v */
function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  assert.ok(m, `provider version must be an exact x.y.z pin, got ${JSON.stringify(v)}`);
  return m.slice(1).map(Number);
}

/** @param {number[]} a @param {number[]} b */
function atLeast(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

describe("asset-only releases reach the plan", () => {
  it("pins a Cloudflare provider that hashes the asset manifest at plan time", () => {
    const versions = read("infra/versions.tf");
    const m = /cloudflare\s*=\s*\{[^}]*version\s*=\s*"([^"]+)"/s.exec(versions);
    assert.ok(m, "versions.tf must pin cloudflare/cloudflare");
    assert.ok(atLeast(parseVersion(m[1]), MIN_PROVIDER), `cloudflare provider ${m[1]} is older than ${MIN_PROVIDER.join(".")}`);
    const lock = read("infra/.terraform.lock.hcl");
    const locked = /provider "registry\.opentofu\.org\/cloudflare\/cloudflare" \{\s*version\s*=\s*"([^"]+)"/.exec(lock);
    assert.ok(locked, "the lock file must pin the cloudflare provider");
    assert.equal(locked[1], m[1], "the lock file and versions.tf must agree");
  });

  it("uploads the whole public/ directory as the Worker's assets", () => {
    const main = read("infra/main.tf");
    assert.match(main, /assets\s*=\s*\{\s*directory\s*=\s*"\$\{path\.module\}\/\.\.\/public"/);
    assert.ok(fs.existsSync(path.join(ROOT, "public", "index.html")));
  });

  it("an asset-only change gives a new page revision for the smoke check to require", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asset-only-"));
    try {
      for (const f of fs.readdirSync(path.join(ROOT, "public"))) {
        fs.copyFileSync(path.join(ROOT, "public", f), path.join(dir, f));
      }
      const before = computeSiteRevision(dir);
      fs.appendFileSync(path.join(dir, "styles.css"), "\n/* asset-only change */\n");
      assert.notEqual(computeSiteRevision(dir), before, "a CSS-only edit must change the revision");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
