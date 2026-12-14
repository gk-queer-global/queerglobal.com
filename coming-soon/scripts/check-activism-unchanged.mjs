/**
 * Ensure activism.grandkru.com was not replaced by the queerglobal coming-soon page.
 *
 * @module check-activism-unchanged
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXPECTED_COMING_SOON_TITLE } from "./check-production-site.mjs";

export const DEFAULT_ACTIVISM_URL = "https://activism.grandkru.com";

/** activism.grandkru.com may return 401 when Basic Auth is enabled. */
export const ALLOWED_ACTIVISM_HTTP_STATUSES = [200, 401];

/**
 * @param {number} status
 * @returns {boolean}
 */
export function isAllowedActivismHttpStatus(status) {
  return ALLOWED_ACTIVISM_HTTP_STATUSES.includes(status);
}

/**
 * @param {string} html
 * @param {string} forbiddenTitle
 * @returns {boolean}
 */
export function activismHtmlLooksUnchanged(html, forbiddenTitle = EXPECTED_COMING_SOON_TITLE) {
  return !html.includes(forbiddenTitle);
}

/**
 * @param {string} [url]
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   forbiddenTitle?: string,
 * }} [options]
 * @returns {Promise<{ ok: true } | { ok: false, error: string, status: number | null }>}
 */
export async function checkActivismUnchanged(url = DEFAULT_ACTIVISM_URL, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const forbiddenTitle = options.forbiddenTitle ?? EXPECTED_COMING_SOON_TITLE;

  try {
    const response = await fetchImpl(url, {
      redirect: "follow",
      headers: { Accept: "text/html" },
    });
    const body = await response.text();

    if (!isAllowedActivismHttpStatus(response.status)) {
      return {
        ok: false,
        status: response.status,
        error: `Expected HTTP ${ALLOWED_ACTIVISM_HTTP_STATUSES.join(" or ")}, got ${response.status}.`,
      };
    }

    if (!activismHtmlLooksUnchanged(body, forbiddenTitle)) {
      return {
        ok: false,
        status: response.status,
        error: `${url} unexpectedly includes coming-soon title text: ${forbiddenTitle}`,
      };
    }
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: null, error: message };
  }
}

/**
 * What one probe says about the deploy. Only `coming-soon-leak` is evidence that
 * this deploy changed Activism: the coming-soon stack touches its own Worker and
 * hostname, so the one way it can break Activism is by serving its page there.
 * An outage is not evidence, because Activism can fail on its own (GKT-2188 review).
 *
 * @param {{ ok: boolean, error?: string }} result
 * @param {string} [forbiddenTitle]
 * @returns {"healthy" | "coming-soon-leak" | "unavailable"}
 */
export function classifyActivismResult(result, forbiddenTitle = EXPECTED_COMING_SOON_TITLE) {
  if (result.ok) {
    return "healthy";
  }
  if (result.error?.includes(`includes coming-soon title text: ${forbiddenTitle}`)) {
    return "coming-soon-leak";
  }
  return "unavailable";
}

/**
 * Probes up to `attempts` times, `delayMs` apart. Stops early on a healthy
 * answer or a leak (a leak is decisive; retrying would only delay recovery).
 *
 * @param {string} url
 * @param {{ attempts?: number, delayMs?: number, sleepFn?: (ms: number) => Promise<void>, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ state: "healthy" | "coming-soon-leak" | "unavailable", attempts: number, error?: string }>}
 */
export async function probeActivism(url = DEFAULT_ACTIVISM_URL, options = {}) {
  const attempts = Math.max(1, options.attempts ?? 3);
  const delayMs = options.delayMs ?? 10_000;
  const sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  /** @type {{ ok: boolean, error?: string }} */
  let last = { ok: false };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    last = await checkActivismUnchanged(url, options);
    const state = classifyActivismResult(last);
    if (state !== "unavailable") {
      return { state, attempts: attempt, error: last.error };
    }
    if (attempt < attempts) {
      await sleepFn(delayMs);
    }
  }
  return { state: "unavailable", attempts, error: last.error };
}

/**
 * Decides the exit code after a deploy.
 *
 * @param {"healthy" | "coming-soon-leak" | "unavailable"} after
 * @param {"healthy" | "coming-soon-leak" | "unavailable" | null} baseline null when no baseline was recorded
 * @returns {{ exitCode: 0 | 1, level: "ok" | "warning" | "error", message: string }}
 */
export function judgeActivism(after, baseline) {
  if (after === "coming-soon-leak") {
    return { exitCode: 1, level: "error", message: "Activism is serving the coming-soon page: this deploy changed it." };
  }
  if (after === "healthy") {
    return { exitCode: 0, level: "ok", message: "Activism does not show the coming-soon page." };
  }
  const was =
    baseline === "healthy"
      ? "It was healthy before the deploy, so look at it now"
      : baseline === null
        ? "No pre-deploy baseline was recorded"
        : `It was already ${baseline} before the deploy`;
  return {
    exitCode: 0,
    level: "warning",
    message: `Activism is unreachable or answering unexpectedly. ${was}. Not treated as caused by this deploy, so no rollback or cleanup is triggered.`,
  };
}

const VALID_STATES = new Set(["healthy", "coming-soon-leak", "unavailable"]);

/**
 * CLI:
 *   check-activism-unchanged.mjs --baseline FILE [URL]  record the pre-deploy state; never fails
 *   check-activism-unchanged.mjs [--compare FILE] [URL]  fail only on a coming-soon leak
 *
 * @param {string[]} argv
 * @param {Parameters<typeof probeActivism>[1] & { writeFile?: (p: string, s: string) => void, readFile?: (p: string) => string }} [options]
 * @returns {Promise<number>}
 */
export async function runActivismUnchangedCheck(argv = process.argv.slice(2), options = {}) {
  const args = [...argv];
  /** @type {string | undefined} */
  let baselineOut;
  /** @type {string | undefined} */
  let compareWith;
  for (const flag of ["--baseline", "--compare"]) {
    const at = args.indexOf(flag);
    if (at !== -1) {
      const value = args[at + 1];
      if (!value || value.startsWith("--")) {
        console.error(`${flag} needs a file path.`);
        return 1;
      }
      if (flag === "--baseline") baselineOut = value;
      else compareWith = value;
      args.splice(at, 2);
    }
  }
  const url = args[0] ?? DEFAULT_ACTIVISM_URL;
  const writeFile = options.writeFile ?? ((p, s) => fs.writeFileSync(p, s, "utf8"));
  const readFile = options.readFile ?? ((p) => fs.readFileSync(p, "utf8"));
  const probe = await probeActivism(url, options);

  if (baselineOut) {
    writeFile(baselineOut, `${probe.state}\n`);
    console.log(`Activism baseline before deploy: ${probe.state} (${probe.attempts} attempt(s)).`);
    return 0;
  }

  /** @type {"healthy" | "coming-soon-leak" | "unavailable" | null} */
  let baseline = null;
  if (compareWith) {
    try {
      const recorded = readFile(compareWith).trim();
      baseline = VALID_STATES.has(recorded) ? /** @type {any} */ (recorded) : null;
    } catch {
      baseline = null;
    }
  }
  const verdict = judgeActivism(probe.state, baseline);
  if (verdict.level === "ok") {
    console.log(`OK ${url}: ${verdict.message}`);
  } else if (verdict.level === "warning") {
    console.log(`::warning title=Activism check::${verdict.message} Last error: ${probe.error ?? "none"}`);
  } else {
    console.error(`Activism check failed: ${verdict.message}`);
  }
  return verdict.exitCode;
}

const thisFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(thisFile)
) {
  process.exitCode = await runActivismUnchangedCheck();
}
