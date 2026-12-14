/**
 * CLI: `node scripts/stamp-site-revision.mjs` writes the current content revision
 * into public/index.html. `--check` changes nothing and exits 1 when the recorded
 * revision is stale, so CI catches an edit to public/ that skipped the stamp.
 *
 * @module stamp-site-revision
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computeSiteRevision, readRevision, stampSiteRevision } from "./lib/site-revision.mjs";

export const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");

/**
 * @param {string[]} argv
 * @param {string} [publicDir]
 * @returns {number} exit code
 */
export function runStampCli(argv, publicDir = PUBLIC_DIR) {
  if (argv.includes("--check")) {
    const recorded = readRevision(fs.readFileSync(path.join(publicDir, "index.html"), "utf8"));
    const expected = computeSiteRevision(publicDir);
    if (recorded !== expected) {
      console.error(
        `public/index.html records revision ${JSON.stringify(recorded)}, but the content is ${expected}. ` +
          "Run `npm run stamp:revision` and commit the result.",
      );
      return 1;
    }
    console.log(`OK site revision ${expected} is current.`);
    return 0;
  }
  const { revision, changed } = stampSiteRevision(publicDir);
  console.log(changed ? `Stamped site revision ${revision}.` : `Site revision ${revision} was already current.`);
  return 0;
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(thisFile)) {
  process.exitCode = runStampCli(process.argv.slice(2));
}
