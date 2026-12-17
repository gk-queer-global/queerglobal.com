#!/usr/bin/env node
/**
 * Copies the static site into the folder `wrangler pages deploy` uploads
 * (GKT-2204). Usage: node scripts/stage-pages-site.mjs <destination>
 *
 * Leaves out everything that isn't a public asset: dotfiles, scripts, tests,
 * migrations, package.json, and functions/. Pages compiles Functions from
 * `<cwd>/functions` when the deploy runs from the repo root (wrangler 4.152.0,
 * `pages deploy`: `customFunctionsDirectory || path.join(process.cwd(), "functions")`),
 * so the password gate still deploys. Copying functions/ into the upload
 * folder would only publish its source as static files.
 *
 * Matching follows the rsync excludes this replaces: a name is left out
 * wherever it appears in the tree.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Names never copied, at any depth. */
export const EXCLUDED_NAMES = Object.freeze(["scripts", "tests", "migrations", "package.json", "functions"]);

/** True when a path (relative to the site root) must stay out of the upload. */
export function isExcluded(relativePath) {
  if (relativePath === "") return false;
  return relativePath
    .split(/[\\/]/)
    .some((part) => part.startsWith(".") || EXCLUDED_NAMES.includes(part));
}

/** Copies `root` into `destination`, leaving out excluded paths. Returns the destination. */
export function stagePagesSite(root, destination) {
  const source = resolve(root);
  const target = resolve(destination);
  if (target === source || target.startsWith(source + sep)) {
    throw new Error(`destination ${target} must be outside the site root ${source}`);
  }
  mkdirSync(target, { recursive: true });
  cpSync(source, target, {
    recursive: true,
    filter: (path) => !isExcluded(relative(source, path)),
  });
  return target;
}

/** Every file under `dir`, as paths relative to it with `/` separators, sorted. */
export function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

const isMain = process.argv[1] && basename(fileURLToPath(import.meta.url)) === basename(process.argv[1]);
if (isMain) {
  const destination = process.argv[2];
  if (!destination) {
    console.error("usage: node scripts/stage-pages-site.mjs <destination>");
    process.exit(2);
  }
  const root = fileURLToPath(new URL("..", import.meta.url));
  const staged = stagePagesSite(root, destination);
  console.error(`staged ${listFiles(staged).length} files into ${staged}`);
}
