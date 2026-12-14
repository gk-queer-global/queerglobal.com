/**
 * Production smoke check for the Queer Global coming-soon page.
 *
 * @module check-production-site
 * @exports {string} EXPECTED_COMING_SOON_TITLE - Document title substring required in HTML.
 * @exports {number} EXPECTED_HTTP_STATUS - Required successful HTTP status (200).
 * @exports {htmlContainsTitle} htmlContainsTitle - Test whether the HTML's one <title> element is exactly the title text.
 * @exports {checkComingSoonProduction} checkComingSoonProduction - Fetch URL (no redirects) and validate status, host, title and revision.
 * @exports {checkComingSoonProductionWithRetries} checkComingSoonProductionWithRetries - Retry until success or budget exhausted.
 * @exports {parseRetryConfigFromEnv} parseRetryConfigFromEnv - Read retry settings from environment variables.
 * @exports {runComingSoonCheck} runComingSoonCheck - CLI helper; returns process exit code.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computeSiteRevision, readRevision } from "./lib/site-revision.mjs";
import { runCliWithErrorReport } from "./lib/sentry-report.mjs";

/** @typedef {{ ok: true, status: number, titleFound: true, revision?: string }} ComingSoonOk */
/** @typedef {{ ok: false, status: number | null, error: string }} ComingSoonFail */

export const EXPECTED_COMING_SOON_TITLE = "Queer Global: coming soon";
export const EXPECTED_HTTP_STATUS = 200;

/** CLI flag: skip the revision check (manual Worker rollback to an older version). */
export const ANY_REVISION_FLAG = "--any-revision";

/**
 * CLI option: `--public-dir <path>` names the public/ folder whose revision is expected. The
 * release-tag redeploy runs this check from the reviewed workflow checkout while the release
 * sits in its own folder, so the expected revision must come from the release (GKT-2188).
 */
export const PUBLIC_DIR_OPTION = "--public-dir";

/**
 * Split CLI arguments into the URL, the any-revision flag and an optional public/ folder.
 *
 * @param {string[]} argv
 * @returns {{ ok: true, url: string, anyRevision: boolean, publicDir?: string } | { ok: false, error: string }}
 */
export function parseCheckArgs(argv) {
  let anyRevision = false;
  /** @type {string | undefined} */
  let publicDir;
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === ANY_REVISION_FLAG) {
      anyRevision = true;
    } else if (a === PUBLIC_DIR_OPTION) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return { ok: false, error: `${PUBLIC_DIR_OPTION} needs a folder.` };
      publicDir = v;
      i += 1;
    } else {
      positional.push(a);
    }
  }
  if (anyRevision && publicDir !== undefined) {
    return { ok: false, error: `${ANY_REVISION_FLAG} and ${PUBLIC_DIR_OPTION} can't be used together.` };
  }
  if (positional.length > 1) return { ok: false, error: `Expected one URL, got ${positional.length}.` };
  return { ok: true, url: positional[0] ?? "https://queerglobal.grandkru.com", anyRevision, publicDir };
}

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TOTAL_MS = 300_000;
const DEFAULT_INITIAL_DELAY_MS = 5_000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_BACKOFF_MULTIPLIER = 1.5;

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{
 *   maxTotalMs: number,
 *   initialDelayMs: number,
 *   maxDelayMs: number,
 *   backoffMultiplier: number,
 * }}
 */
export function parseRetryConfigFromEnv(env = process.env) {
  const readInt = (key, fallback) => {
    const raw = env[key];
    if (raw === undefined || raw === "") {
      return fallback;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`${key} must be a non-negative integer, got ${raw}`);
    }
    return parsed;
  };

  const readFloat = (key, fallback) => {
    const raw = env[key];
    if (raw === undefined || raw === "") {
      return fallback;
    }
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`${key} must be a positive number, got ${raw}`);
    }
    return parsed;
  };

  return {
    maxTotalMs: readInt("CHECK_PRODUCTION_MAX_TOTAL_MS", DEFAULT_MAX_TOTAL_MS),
    initialDelayMs: readInt(
      "CHECK_PRODUCTION_INITIAL_DELAY_MS",
      DEFAULT_INITIAL_DELAY_MS,
    ),
    maxDelayMs: readInt("CHECK_PRODUCTION_MAX_DELAY_MS", DEFAULT_MAX_DELAY_MS),
    backoffMultiplier: readFloat(
      "CHECK_PRODUCTION_BACKOFF_MULTIPLIER",
      DEFAULT_BACKOFF_MULTIPLIER,
    ),
  };
}

/**
 * @param {string} html
 * @param {string} expectedTitle
 * @returns {boolean}
 */
export function htmlContainsTitle(html, expectedTitle = EXPECTED_COMING_SOON_TITLE) {
  const titles = [...html.matchAll(/<title>([^<]*)<\/title>/gi)];
  return titles.length === 1 && titles[0][1].trim() === expectedTitle;
}

/**
 * @param {string} url
 * @param {{
 *   expectedTitle?: string,
 *   expectedStatus?: number,
 *   expectedHost?: string,
 *   expectedRevision?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<ComingSoonOk | ComingSoonFail>}
 */
export async function checkComingSoonProduction(url, options = {}) {
  const expectedHost = (options.expectedHost ?? new URL(url).host).toLowerCase();
  const expectedRevision = options.expectedRevision;
  const expectedTitle = options.expectedTitle ?? EXPECTED_COMING_SOON_TITLE;
  const expectedStatus = options.expectedStatus ?? EXPECTED_HTTP_STATUS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      // A redirect could land on another host or an older page with the same title.
      redirect: "manual",
      signal: controller.signal,
      headers: { Accept: "text/html" },
    });
    const status = response.status;

    if (status >= 300 && status < 400) {
      const location = response.headers?.get?.("location") ?? "";
      let target = "an unknown location";
      try {
        target = new URL(location, url).host || target;
      } catch {
        // keep the generic wording; never echo a malformed header into the log
      }
      return { ok: false, status, error: `Expected HTTP ${expectedStatus}, got a ${status} redirect to ${target}.` };
    }

    if (response.url) {
      const servedHost = new URL(response.url).host.toLowerCase();
      if (servedHost !== expectedHost) {
        return { ok: false, status, error: `Response came from ${servedHost}, expected ${expectedHost}.` };
      }
    }

    // Bodies are never logged: a failure names what was wrong, not what the page said.
    const body = await response.text();

    if (status !== expectedStatus) {
      return { ok: false, status, error: `Expected HTTP ${expectedStatus}, got ${status}.` };
    }

    if (!htmlContainsTitle(body, expectedTitle)) {
      return { ok: false, status, error: `Page title is not exactly: ${expectedTitle}` };
    }

    if (expectedRevision !== undefined) {
      const served = readRevision(body);
      if (served !== expectedRevision) {
        return {
          ok: false,
          status,
          error: `Page revision is ${served === null ? "missing" : served}, expected ${expectedRevision} (an older or different release is being served).`,
        };
      }
      return { ok: true, status, titleFound: true, revision: served };
    }

    return { ok: true, status, titleFound: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: null,
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {string} url
 * @param {{
 *   expectedTitle?: string,
 *   expectedStatus?: number,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   maxTotalMs?: number,
 *   initialDelayMs?: number,
 *   maxDelayMs?: number,
 *   backoffMultiplier?: number,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   logFn?: (entry: Record<string, unknown>) => void,
 *   nowFn?: () => number,
 * }} [options]
 * @returns {Promise<ComingSoonOk | ComingSoonFail>}
 */
export async function checkComingSoonProductionWithRetries(url, options = {}) {
  const envRetry = parseRetryConfigFromEnv();
  const maxTotalMs = options.maxTotalMs ?? envRetry.maxTotalMs;
  const initialDelayMs = options.initialDelayMs ?? envRetry.initialDelayMs;
  const maxDelayMs = options.maxDelayMs ?? envRetry.maxDelayMs;
  const backoffMultiplier = options.backoffMultiplier ?? envRetry.backoffMultiplier;
  const sleepFn =
    options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const logFn = options.logFn ?? ((entry) => console.log(JSON.stringify(entry)));
  const nowFn = options.nowFn ?? (() => Date.now());

  const startedAtMs = nowFn();
  let attempt = 0;
  let delayMs = initialDelayMs;
  /** @type {ComingSoonOk | ComingSoonFail | undefined} */
  let lastResult;

  while (true) {
    attempt += 1;
    const attemptStartedAtMs = nowFn();
    lastResult = await checkComingSoonProduction(url, options);

    logFn({
      event: "production_smoke_check_attempt",
      url,
      attempt,
      ok: lastResult.ok,
      httpStatus: lastResult.status,
      error: lastResult.ok ? undefined : lastResult.error,
      elapsedMs: attemptStartedAtMs - startedAtMs,
    });

    if (lastResult.ok) {
      return lastResult;
    }

    const elapsedMs = nowFn() - startedAtMs;
    if (elapsedMs >= maxTotalMs) {
      logFn({
        event: "production_smoke_check_exhausted",
        url,
        attempts: attempt,
        maxTotalMs,
        lastError: lastResult.error,
      });
      return lastResult;
    }

    const remainingMs = maxTotalMs - elapsedMs;
    const waitMs = Math.min(delayMs, remainingMs);
    if (waitMs <= 0) {
      logFn({
        event: "production_smoke_check_exhausted",
        url,
        attempts: attempt,
        maxTotalMs,
        lastError: lastResult.error,
      });
      return lastResult;
    }

    logFn({
      event: "production_smoke_check_backoff",
      url,
      attempt,
      waitMs,
      nextAttempt: attempt + 1,
    });

    await sleepFn(waitMs);
    delayMs = Math.min(Math.ceil(delayMs * backoffMultiplier), maxDelayMs);
  }
}

/**
 * @param {string[]} argv
 * @param {{ expectedRevision?: string, publicDir?: string } & Parameters<typeof checkComingSoonProductionWithRetries>[1]} [options]
 * @returns {Promise<number>}
 */
export async function runComingSoonCheck(argv = process.argv.slice(2), options = {}) {
  // `--any-revision` is for a manual rollback to a Worker version whose page revision
  // this checkout can't know. Status, host, redirects and the exact title are still
  // checked (GKT-2188 review, manual recovery health checks).
  const args = parseCheckArgs(argv);
  if (!args.ok) {
    console.error(`Production check: ${args.error}`);
    return 2;
  }
  const { url, anyRevision } = args;
  const publicDir = args.publicDir ?? options.publicDir ?? PUBLIC_DIR;
  if (!anyRevision && options.expectedRevision === undefined && !fs.existsSync(path.join(publicDir, "index.html"))) {
    console.error(`Production check: no index.html in ${publicDir}, so the expected revision is unknown.`);
    return 2;
  }
  // The revision of the deployed public/ (this checkout's, or the release's under --public-dir).
  const expectedRevision = anyRevision ? undefined : (options.expectedRevision ?? computeSiteRevision(publicDir));
  const result = await checkComingSoonProductionWithRetries(url, { ...options, expectedRevision });
  if (result.ok) {
    const what = anyRevision ? "(any revision)" : `and revision ${expectedRevision}`;
    console.log(`OK ${url} returned ${result.status} with the expected title ${what}.`);
    return 0;
  }
  console.error(`Production check failed for ${url}: ${result.error}`);
  if (result.status !== null) {
    console.error(`HTTP status: ${result.status}`);
  }
  return 1;
}

const thisFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(thisFile)
) {
  runCliWithErrorReport(
    async () => {
      process.exitCode = await runComingSoonCheck();
      if (process.exitCode !== 0) {
        throw new Error("Production smoke check failed.");
      }
    },
    { component: "deploy-smoke" },
  ).catch(() => {
    process.exitCode = 1;
  });
}
