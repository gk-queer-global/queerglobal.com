/**
 * Verify a replacement Doppler service token before the old one is revoked (GKT-2188 review:
 * service-token handoff).
 *
 * The bootstrap stack replaces `doppler_service_token.github_actions_production` with
 * create_before_destroy, so the old token stays active while the new one is created and
 * written to the GitHub environment secret. `terraform_data.doppler_token_handoff` runs this
 * check after both writes and before OpenTofu destroys the old token. If the check fails, the
 * apply stops and the old token is left in place (OpenTofu keeps it as a deposed object and
 * destroys it on the next successful apply).
 *
 * Checks:
 * 1. The new token can read its Doppler config (secrets download, read access).
 * 2. GitHub reports the environment secret as updated at or after the plan started.
 *
 * Inputs come from the environment, never argv, and no token or response body is printed.
 *
 * @module verify-doppler-token-handoff
 */

import { pathToFileURL } from "node:url";

export const DOPPLER_API_BASE = "https://api.doppler.com";
export const GITHUB_API_BASE = "https://api.github.com";

/** Environment variables the check reads. */
export const HANDOFF_ENV = Object.freeze([
  "HANDOFF_DOPPLER_TOKEN",
  "HANDOFF_DOPPLER_PROJECT",
  "HANDOFF_DOPPLER_CONFIG",
  "HANDOFF_GITHUB_TOKEN",
  "HANDOFF_GITHUB_OWNER",
  "HANDOFF_GITHUB_REPO",
  "HANDOFF_GITHUB_ENVIRONMENT",
  "HANDOFF_SECRET_NAME",
  "HANDOFF_NOT_BEFORE",
]);

/**
 * @typedef {{ ok: true } | { ok: false, error: string }} HandoffResult
 */

/**
 * Read and validate the inputs.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: true, input: Record<string, string> } | { ok: false, error: string }}
 */
export function readHandoffInput(env) {
  const missing = HANDOFF_ENV.filter((k) => !env[k]);
  if (missing.length > 0) {
    return { ok: false, error: `Token handoff check is missing: ${missing.join(", ")}.` };
  }
  if (Number.isNaN(Date.parse(/** @type {string} */ (env.HANDOFF_NOT_BEFORE)))) {
    return { ok: false, error: "HANDOFF_NOT_BEFORE is not a timestamp." };
  }
  /** @type {Record<string, string>} */
  const input = {};
  for (const k of HANDOFF_ENV) input[k] = /** @type {string} */ (env[k]);
  return { ok: true, input };
}

/**
 * Check that the new token reads its config. The response body holds secret values,
 * so only the status is used and the body is discarded unread.
 *
 * @param {Record<string, string>} input
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<HandoffResult>}
 */
export async function checkDopplerTokenReads(input, fetchImpl) {
  const q = new URLSearchParams({
    project: input.HANDOFF_DOPPLER_PROJECT,
    config: input.HANDOFF_DOPPLER_CONFIG,
    format: "json",
  });
  let res;
  try {
    res = await fetchImpl(`${DOPPLER_API_BASE}/v3/configs/config/secrets/download?${q}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.HANDOFF_DOPPLER_TOKEN}`, Accept: "application/json" },
    });
  } catch {
    return { ok: false, error: "The new Doppler service token could not be checked: request failed." };
  }
  await res.body?.cancel?.();
  if (res.status !== 200) {
    return {
      ok: false,
      error: `The new Doppler service token could not read ${input.HANDOFF_DOPPLER_PROJECT}/${input.HANDOFF_DOPPLER_CONFIG} (HTTP ${res.status}).`,
    };
  }
  return { ok: true };
}

/**
 * Check that GitHub reports the environment secret as updated during this apply.
 * GitHub never returns a secret's value, so the update time is the evidence.
 *
 * @param {Record<string, string>} input
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<HandoffResult>}
 */
export async function checkGithubSecretUpdated(input, fetchImpl) {
  const p = [
    "repos",
    input.HANDOFF_GITHUB_OWNER,
    input.HANDOFF_GITHUB_REPO,
    "environments",
    input.HANDOFF_GITHUB_ENVIRONMENT,
    "secrets",
    input.HANDOFF_SECRET_NAME,
  ]
    .map(encodeURIComponent)
    .join("/");
  let res;
  try {
    res = await fetchImpl(`${GITHUB_API_BASE}/${p}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${input.HANDOFF_GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
  } catch {
    return { ok: false, error: "The GitHub environment secret could not be checked: request failed." };
  }
  if (res.status !== 200) {
    return { ok: false, error: `GitHub environment secret ${input.HANDOFF_SECRET_NAME} could not be read (HTTP ${res.status}).` };
  }
  /** @type {{ updated_at?: string }} */
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, error: "GitHub returned an unreadable environment secret record." };
  }
  const updated = Date.parse(body.updated_at ?? "");
  if (Number.isNaN(updated)) {
    return { ok: false, error: "GitHub's environment secret record has no update time." };
  }
  // GitHub reports whole seconds, so compare against the start of the plan's second.
  const notBefore = Math.floor(Date.parse(input.HANDOFF_NOT_BEFORE) / 1000) * 1000;
  if (updated < notBefore) {
    return {
      ok: false,
      error: `GitHub environment secret ${input.HANDOFF_SECRET_NAME} was last updated ${body.updated_at}, before this apply started; the new token was not installed.`,
    };
  }
  return { ok: true };
}

/**
 * Run both checks. Doppler first: a token that can't read is the failure that breaks deploys.
 *
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<HandoffResult>}
 */
export async function verifyDopplerTokenHandoff({ env = process.env, fetchImpl = fetch } = {}) {
  const parsed = readHandoffInput(env);
  if (!parsed.ok) return parsed;
  const doppler = await checkDopplerTokenReads(parsed.input, fetchImpl);
  if (!doppler.ok) return doppler;
  return checkGithubSecretUpdated(parsed.input, fetchImpl);
}

/**
 * CLI entry: exit 0 when verified, 1 otherwise. Prints only the result line.
 *
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, log?: (s: string) => void, error?: (s: string) => void }} [opts]
 * @returns {Promise<number>}
 */
export async function runVerifyDopplerTokenHandoffCli({ env = process.env, fetchImpl = fetch, log = console.log, error = console.error } = {}) {
  const r = await verifyDopplerTokenHandoff({ env, fetchImpl });
  if (!r.ok) {
    error(`${r.error} The old token stays active; fix the cause and re-run the apply.`);
    return 1;
  }
  log("Token handoff verified: the new Doppler token reads its config and GitHub has the updated secret. OpenTofu may now revoke the old token.");
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await runVerifyDopplerTokenHandoffCli();
}
