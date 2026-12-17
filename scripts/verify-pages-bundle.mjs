#!/usr/bin/env node
/**
 * Offline check of what a Pages deploy would ship (GKT-2204):
 *   1. stages the site the way CI does, and fails if the upload folder holds
 *      any Functions source (functions/, _middleware.js) or other excluded file;
 *   2. builds the Functions bundle the way `wrangler pages deploy` does from
 *      the repo root, and fails unless it contains the staging password gate
 *      and the login limit's D1 binding.
 *
 * Usage: node scripts/verify-pages-bundle.mjs   (needs network once for npx)
 * Nothing is deployed and no Cloudflare account is used.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isExcluded, listFiles, stagePagesSite } from "./stage-pages-site.mjs";

const WRANGLER = "wrangler@4.152.0";

/** Markers that only the gate and the login limit put in the bundle. */
export const GATE_MARKERS = Object.freeze({
  "password gate realm": 'QueerGlobal staging',
  "Basic Auth challenge": "WWW-Authenticate",
  "login limit D1 binding": "LOGIN_THROTTLE_DB",
});

/** Files in the staged upload that should never be there. */
export function leakedFiles(stagedFiles) {
  return stagedFiles.filter((file) => isExcluded(file) || basename(file) === "_middleware.js");
}

/** Names of gate markers missing from a built bundle's text. */
export function missingMarkers(bundleText) {
  return Object.entries(GATE_MARKERS)
    .filter(([, marker]) => !bundleText.includes(marker))
    .map(([name]) => name);
}

function buildFunctions(root, outdir) {
  const run = spawnSync(
    "npx",
    ["--yes", WRANGLER, "pages", "functions", "build", "--outdir", outdir],
    { cwd: root, encoding: "utf8", timeout: 240_000, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
  );
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`wrangler pages functions build failed (${run.status}):\n${run.stderr}`);
  const text = readdirSync(outdir, { recursive: true })
    .filter((file) => String(file).endsWith(".js"))
    .map((file) => readFileSync(join(outdir, String(file)), "utf8"))
    .join("\n");
  if (!text) throw new Error(`wrangler wrote no JavaScript into ${outdir}`);
  return text;
}

const isMain = process.argv[1] && basename(fileURLToPath(import.meta.url)) === basename(process.argv[1]);
if (isMain) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const work = mkdtempSync(join(tmpdir(), "qg-pages-bundle-"));
  try {
    const staged = listFiles(stagePagesSite(root, join(work, "site")));
    const leaked = leakedFiles(staged);
    if (!staged.includes("index.html")) throw new Error("the staged upload has no index.html");
    if (leaked.length) throw new Error(`the staged upload holds files it must not:\n  ${leaked.join("\n  ")}`);
    console.log(`upload folder: ${staged.length} files, no Functions source or excluded files`);

    const missing = missingMarkers(buildFunctions(root, join(work, "functions-out")));
    if (missing.length) throw new Error(`the Functions bundle is missing: ${missing.join(", ")}`);
    console.log(`functions bundle: has ${Object.keys(GATE_MARKERS).join(", ")}`);
    console.log("pages bundle check passed");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
