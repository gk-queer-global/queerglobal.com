/**
 * A content revision for the static coming-soon site, so the production smoke
 * check can tell this release from an older one with the same title (GKT-2188
 * review: "verify the expected host and an identifier or asset hash for the
 * deployed revision").
 *
 * The revision is a hash of every file under `public/`, with the revision meta
 * tag's own value blanked out so the stamp does not change the hash it records.
 * `index.html` carries it as `<meta name="qg-revision" content="...">`. The smoke
 * check reads that tag from the served page. A meta tag survives HTML rewriting
 * by zone features such as Email Address Obfuscation, which a whole-body hash
 * would not.
 *
 * @module site-revision
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const REVISION_META_NAME = "qg-revision";
export const REVISION_LENGTH = 16;

const META_PATTERN = /<meta name="qg-revision" content="([^"]*)">/;
const META_PATTERN_GLOBAL = /<meta name="qg-revision" content="([^"]*)">/g;

/**
 * @param {string} html
 * @returns {string} the HTML with the revision value blanked
 */
export function blankRevision(html) {
  return html.replace(META_PATTERN_GLOBAL, `<meta name="${REVISION_META_NAME}" content="">`);
}

/**
 * @param {string} html
 * @returns {string | null} the revision recorded in the HTML, or null when absent or repeated
 */
export function readRevision(html) {
  const matches = [...html.matchAll(META_PATTERN_GLOBAL)];
  if (matches.length !== 1) {
    return null;
  }
  return matches[0][1];
}

/**
 * @param {string} dir
 * @returns {string[]} file paths relative to `dir`, sorted, with forward slashes
 */
function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.isFile()) {
        out.push(child);
      }
    }
  };
  walk("");
  return out.sort();
}

/**
 * @param {string} publicDir
 * @returns {string} a lowercase hex revision of REVISION_LENGTH characters
 */
export function computeSiteRevision(publicDir) {
  const manifest = crypto.createHash("sha256");
  for (const rel of listFiles(publicDir)) {
    let bytes = fs.readFileSync(path.join(publicDir, rel));
    if (rel.endsWith(".html")) {
      bytes = Buffer.from(blankRevision(bytes.toString("utf8")), "utf8");
    }
    const fileHash = crypto.createHash("sha256").update(bytes).digest("hex");
    manifest.update(`${rel}\0${fileHash}\n`);
  }
  return manifest.digest("hex").slice(0, REVISION_LENGTH);
}

/**
 * Writes the current revision into `index.html`. Adds the tag before `</head>`
 * when it is missing.
 *
 * @param {string} publicDir
 * @returns {{ revision: string, changed: boolean }}
 */
export function stampSiteRevision(publicDir) {
  const indexPath = path.join(publicDir, "index.html");
  const html = fs.readFileSync(indexPath, "utf8");
  let next = html;
  if (!META_PATTERN.test(next)) {
    if (!next.includes("</head>")) {
      throw new Error(`${indexPath} has no </head> to put the revision tag before.`);
    }
    next = next.replace("</head>", `  <meta name="${REVISION_META_NAME}" content="">\n</head>`);
  }
  fs.writeFileSync(indexPath, next, "utf8");
  const revision = computeSiteRevision(publicDir);
  next = next.replace(META_PATTERN, `<meta name="${REVISION_META_NAME}" content="${revision}">`);
  fs.writeFileSync(indexPath, next, "utf8");
  return { revision, changed: next !== html };
}
