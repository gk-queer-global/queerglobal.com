/**
 * Recovery after a failed production apply.
 *
 * A failed `tofu apply` can still have changed production. OpenTofu may publish the
 * new Worker version and then fail on the custom domain. The smoke test and the
 * smoke rollback only run after a successful apply, so without this step a partial
 * apply leaves whatever took effect live (GKT-2188 review, "a partial apply skips
 * recovery").
 *
 * This module reads what is live now, compares it with the version captured before
 * apply, and decides one action:
 *
 * - `none`: the Worker still serves the captured version, so nothing on the Worker
 *   took effect. The job still fails, because the apply failed.
 * - `rollback`: a different version is live. Deploy the captured version at 100%
 *   and read the deployments back to confirm it is live.
 * - `cleanup`: this was a first deploy (the capture step wrote the first-deploy
 *   marker on positive evidence). The caller runs the targeted first-deploy destroy,
 *   which only deletes what OpenTofu recorded in state and checks each identity.
 *
 * Anything it cannot read or explain (empty capture file, a Worker that has gone
 * missing, a live deployment with no usable version, an API error) stops with an
 * error instead of guessing.
 *
 * @module apply-failure-recovery
 * @exports {APPLY_RECOVERY_ACTIONS} APPLY_RECOVERY_ACTIONS
 * @exports {decideApplyFailureRecovery} decideApplyFailureRecovery
 * @exports {readLiveWorker} readLiveWorker
 * @exports {recoverFromFailedApply} recoverFromFailedApply
 * @exports {runApplyFailureRecoveryCli} runApplyFailureRecoveryCli
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readDeploymentsOrAbsent } from "./capture-worker-version.mjs";
import { runCliWithErrorReport } from "./lib/sentry-report.mjs";
import {
  getLatestDeploymentVersionId,
  isValidWorkerVersionId,
  NO_PREVIOUS_WORKER_VERSION,
  rollbackWorkerToVersion,
} from "./worker-rollback.mjs";

export const APPLY_RECOVERY_ACTIONS = Object.freeze({
  NONE: "none",
  ROLLBACK: "rollback",
  CLEANUP: "cleanup",
});

/**
 * @typedef {{ exists: false } | { exists: true, activeVersionId: string | null }} LiveWorker
 * @typedef {{ action: "none" | "rollback" | "cleanup", reason: string, targetVersionId?: string }} RecoveryDecision
 */

/**
 * Pure decision: what to undo after a failed apply.
 *
 * @param {{ previous: string, live?: LiveWorker }} input
 *   `previous` is the content of the capture file; `live` is what Cloudflare reports now.
 *   `live` is not needed (and not read) for a first deploy.
 * @returns {RecoveryDecision}
 */
export function decideApplyFailureRecovery({ previous, live }) {
  const captured = String(previous ?? "").trim();
  if (captured === "") {
    throw new Error("The captured Worker version is empty; refusing to guess between rollback and cleanup.");
  }
  if (captured === NO_PREVIOUS_WORKER_VERSION) {
    return {
      action: APPLY_RECOVERY_ACTIONS.CLEANUP,
      reason: "First deploy: destroy whatever the failed apply recorded in state (Worker and custom domain only).",
    };
  }
  if (!isValidWorkerVersionId(captured)) {
    throw new Error(`The captured Worker version is not a version ID: ${JSON.stringify(captured)}.`);
  }
  if (!live) {
    throw new Error("The live Worker state is required when a previous version was captured.");
  }
  if (!live.exists) {
    throw new Error(
      "The Worker existed before apply and is gone now. A version rollback cannot restore a deleted script; recover it by hand (see infra/README.md).",
    );
  }
  if (live.activeVersionId === null) {
    throw new Error("The Worker has no deployment with a usable version; refusing to guess what is live.");
  }
  if (live.activeVersionId === captured) {
    return {
      action: APPLY_RECOVERY_ACTIONS.NONE,
      reason: `The Worker still serves the captured version ${captured}; the failed apply did not change it.`,
    };
  }
  return {
    action: APPLY_RECOVERY_ACTIONS.ROLLBACK,
    reason: `The Worker serves ${live.activeVersionId}, not the captured ${captured}; rolling back.`,
    targetVersionId: captured,
  };
}

/**
 * Read the Worker's live state. Only Cloudflare's "script not found" code counts as
 * absent; any other failure throws.
 *
 * @param {{ accountId: string, apiToken: string, scriptName: string, fetchImpl: typeof fetch }} input
 * @returns {Promise<LiveWorker>}
 */
export async function readLiveWorker(input) {
  const deployments = await readDeploymentsOrAbsent(input);
  if (deployments === null) {
    return { exists: false };
  }
  return { exists: true, activeVersionId: getLatestDeploymentVersionId(deployments) };
}

/**
 * Decide and, for a rollback, deploy the captured version and confirm it is live.
 * The first-deploy cleanup is left to the caller (it needs OpenTofu and the state backend).
 *
 * @param {{
 *   previous: string,
 *   accountId: string,
 *   apiToken: string,
 *   scriptName: string,
 *   fetchImpl?: typeof fetch,
 *   log?: (line: string) => void,
 * }} input
 * @returns {Promise<RecoveryDecision>}
 */
export async function recoverFromFailedApply({ previous, accountId, apiToken, scriptName, fetchImpl = fetch, log = () => {} }) {
  const api = { accountId, apiToken, scriptName, fetchImpl };
  const firstDeploy = String(previous ?? "").trim() === NO_PREVIOUS_WORKER_VERSION;
  const live = firstDeploy ? undefined : await readLiveWorker(api);
  const decision = decideApplyFailureRecovery({ previous, live });
  log(decision.reason);
  if (decision.action !== APPLY_RECOVERY_ACTIONS.ROLLBACK) {
    return decision;
  }
  const target = /** @type {string} */ (decision.targetVersionId);
  await rollbackWorkerToVersion(accountId, scriptName, target, apiToken, { fetchImpl });
  const after = await readLiveWorker(api);
  if (!after.exists || after.activeVersionId !== target) {
    const seen = after.exists ? after.activeVersionId : "no Worker";
    throw new Error(`Rollback was sent, but the Worker serves ${seen}, not ${target}.`);
  }
  log(`Confirmed: ${scriptName} serves ${target} again.`);
  return decision;
}

/**
 * CLI: `node scripts/apply-failure-recovery.mjs <capture-file> <action-file>`.
 * Writes the action (`none`, `rollback` or `cleanup`) to the action file only after
 * the recovery it names has succeeded (or, for cleanup, been decided).
 *
 * @param {string[]} argv
 * @param {{
 *   accountId?: string,
 *   apiToken?: string,
 *   scriptName?: string,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 * @returns {Promise<number>}
 */
export async function runApplyFailureRecoveryCli(argv = process.argv.slice(2), options = {}) {
  const [captureFile, actionFile] = argv;
  const accountId = options.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = options.apiToken ?? process.env.CLOUDFLARE_API_TOKEN;
  const scriptName = options.scriptName ?? process.env.WORKER_NAME;
  if (!captureFile || !actionFile || !accountId || !apiToken || !scriptName) {
    console.error(
      "Usage: WORKER_NAME=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/apply-failure-recovery.mjs <capture-file> <action-file>",
    );
    return 1;
  }
  const previous = fs.readFileSync(captureFile, "utf8");
  const decision = await recoverFromFailedApply({
    previous,
    accountId,
    apiToken,
    scriptName,
    fetchImpl: options.fetchImpl,
    log: (line) => console.log(line),
  });
  const tmp = `${actionFile}.tmp`;
  fs.writeFileSync(tmp, `${decision.action}\n`, { mode: 0o600 });
  fs.renameSync(tmp, actionFile);
  return 0;
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(thisFile)) {
  process.env.WORKER_NAME ??= "queerglobal-grandkru";
  runCliWithErrorReport(
    async () => {
      process.exitCode = await runApplyFailureRecoveryCli();
      if (process.exitCode !== 0) {
        throw new Error("Recovery after a failed apply did not complete.");
      }
    },
    { component: "apply-failure-recovery" },
  ).catch(() => {
    process.exitCode = 1;
  });
}
