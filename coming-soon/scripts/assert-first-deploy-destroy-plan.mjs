/**
 * Reads `tofu show -json <plan>` on stdin and fails unless the plan only deletes
 * the coming-soon Worker and its custom domain. Failures are reported to Sentry by
 * the calling script's error trap.
 *
 * @module assert-first-deploy-destroy-plan
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FIRST_DEPLOY_DESTROY_ALLOWLIST = Object.freeze([
  "cloudflare_workers_custom_domain.coming_soon",
  "cloudflare_workers_script.coming_soon",
]);

/**
 * Who the cleanup may delete. Each deleted resource's prior state (`change.before`)
 * must match these, so a plan against the wrong state file, account or hostname
 * is refused even when the resource addresses look right (GKT-2188 review).
 *
 * @typedef {{ workerName: string, hostname: string, accountId?: string }} ExpectedIdentity
 */

/** @returns {ExpectedIdentity} */
export function expectedIdentityFromEnv(env = process.env) {
  return {
    workerName: env.WORKER_NAME || "queerglobal-grandkru",
    hostname: env.WORKER_HOSTNAME || "queerglobal.grandkru.com",
    accountId: env.CLOUDFLARE_ACCOUNT_ID || undefined,
  };
}

/**
 * @param {string} address
 * @param {Record<string, unknown> | null | undefined} before
 * @param {ExpectedIdentity} expected
 * @returns {string | null} an error, or null when the identity matches
 */
export function checkDeletedIdentity(address, before, expected) {
  if (!before || typeof before !== "object") {
    return `Destroy plan has no prior state for ${address}; refusing to delete something it cannot identify.`;
  }
  /** @type {Array<[string, unknown, string | undefined]>} */
  const checks =
    address === "cloudflare_workers_script.coming_soon"
      ? [["script_name", before.script_name, expected.workerName], ["account_id", before.account_id, expected.accountId]]
      : [
          ["hostname", before.hostname, expected.hostname],
          ["service", before.service, expected.workerName],
          ["account_id", before.account_id, expected.accountId],
        ];
  for (const [field, actual, want] of checks) {
    if (want === undefined) {
      continue;
    }
    if (actual !== want) {
      return `Destroy plan would delete ${address} with ${field} ${JSON.stringify(actual)}, expected ${JSON.stringify(want)}.`;
    }
  }
  return null;
}

/**
 * @param {{ resource_changes?: Array<{ address: string, change?: { actions?: string[], before?: Record<string, unknown> | null } }> }} plan
 * @param {ExpectedIdentity} [expected]
 * @returns {{ ok: true, deleted: string[] } | { ok: false, error: string }}
 */
export function checkFirstDeployDestroyPlan(plan, expected = expectedIdentityFromEnv()) {
  /** @type {string[]} */
  const deleted = [];
  for (const rc of plan.resource_changes ?? []) {
    const actions = rc.change?.actions ?? [];
    if (actions.length === 1 && actions[0] === "no-op") {
      continue;
    }
    if (!FIRST_DEPLOY_DESTROY_ALLOWLIST.includes(rc.address)) {
      return { ok: false, error: `Destroy plan touches ${rc.address}, which this cleanup may not change.` };
    }
    if (actions.length !== 1 || actions[0] !== "delete") {
      return { ok: false, error: `Destroy plan would ${actions.join("+")} ${rc.address}; only delete is allowed.` };
    }
    const identityError = checkDeletedIdentity(rc.address, rc.change?.before, expected);
    if (identityError) {
      return { ok: false, error: identityError };
    }
    deleted.push(rc.address);
  }
  return { ok: true, deleted };
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(thisFile)) {
  const result = checkFirstDeployDestroyPlan(JSON.parse(fs.readFileSync(0, "utf8")));
  if (result.ok) {
    console.log(JSON.stringify({ event: "first_deploy_destroy_plan_ok", deleted: result.deleted }));
  } else {
    console.error(JSON.stringify({ event: "first_deploy_destroy_plan_rejected", error: result.error }));
    process.exitCode = 1;
  }
}
