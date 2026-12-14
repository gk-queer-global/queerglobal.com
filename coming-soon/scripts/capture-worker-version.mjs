/**
 * Records which Worker version is live before a production apply, so a failed
 * deploy can be rolled back or, on a true first deploy, cleaned up.
 *
 * The first-deploy marker authorizes a destructive cleanup (the Worker and its
 * custom domain are destroyed if the deploy fails). So the marker is written
 * only on positive evidence that both resources were absent before apply:
 * Cloudflare's "script not found" error code for the Worker, and an empty
 * custom-domain lookup for the hostname. Anything ambiguous (an existing Worker
 * with no usable version, a failed domain lookup, a domain that already points
 * somewhere) stops the deploy before apply (GKT-2188 review).
 *
 * @module capture-worker-version
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { cloudflareBearerRequest } from "./lib/cloudflare-github-api.mjs";
import {
  getLatestDeploymentVersionId,
  NO_PREVIOUS_WORKER_VERSION,
  WORKER_SCRIPT_NOT_FOUND_API_CODE,
} from "./worker-rollback.mjs";

export const DEFAULT_WORKER_NAME = "queerglobal-grandkru";
export const DEFAULT_HOSTNAME = "queerglobal.grandkru.com";

/**
 * @typedef {{ kind: "existing", versionId: string }
 *   | { kind: "absent", evidence: { workerErrorCode: number, customDomains: 0 } }} PreviousWorker
 */

/**
 * Reads the Worker's deployments. Returns `null` only when Cloudflare answers
 * with the "script not found" error code; every other failure throws.
 *
 * @param {{ accountId: string, apiToken: string, scriptName: string, fetchImpl: typeof fetch }} input
 * @returns {Promise<Array<{ versions?: Array<{ version_id?: string, percentage?: number }> }> | null>}
 */
export async function readDeploymentsOrAbsent({ accountId, apiToken, scriptName, fetchImpl }) {
  const response = await cloudflareBearerRequest(
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/deployments?limit=5`,
    apiToken,
    fetchImpl,
    { method: "GET" },
  );
  const payload = await response.json();
  if (!response.ok || !payload.success) {
    const codes = (payload.errors ?? []).map((e) => e?.code);
    if (!response.ok && codes.includes(WORKER_SCRIPT_NOT_FOUND_API_CODE)) {
      return null;
    }
    const msg = payload.errors?.[0]?.message ?? response.statusText;
    throw new Error(`List deployments failed (HTTP ${response.status}): ${msg}`);
  }
  const deployments = payload.result?.deployments;
  if (!Array.isArray(deployments)) {
    throw new Error("List deployments returned an unexpected payload (missing result.deployments).");
  }
  return deployments;
}

/**
 * Lists Workers custom domains attached to `hostname` in the account.
 * Route: GET /accounts/{account_id}/workers/domains?hostname=... (Cloudflare API, Workers Domains).
 *
 * @param {{ accountId: string, apiToken: string, hostname: string, fetchImpl: typeof fetch }} input
 * @returns {Promise<Array<{ hostname?: string, service?: string }>>}
 */
export async function listCustomDomainsForHostname({ accountId, apiToken, hostname, fetchImpl }) {
  const response = await cloudflareBearerRequest(
    `/accounts/${accountId}/workers/domains?hostname=${encodeURIComponent(hostname)}`,
    apiToken,
    fetchImpl,
    { method: "GET" },
  );
  const payload = await response.json();
  if (!response.ok || !payload.success) {
    const msg = payload.errors?.[0]?.message ?? response.statusText;
    throw new Error(`List custom domains failed (HTTP ${response.status}): ${msg}`);
  }
  if (!Array.isArray(payload.result)) {
    throw new Error("List custom domains returned an unexpected payload (result is not a list).");
  }
  // The filter is applied server side; keep only exact matches in case it is ever loosened.
  return payload.result.filter((d) => String(d?.hostname ?? "").toLowerCase() === hostname.toLowerCase());
}

/**
 * @param {{ accountId: string, apiToken: string, scriptName: string, hostname: string, fetchImpl?: typeof fetch, allowSplit?: boolean }} input
 * @returns {Promise<PreviousWorker>}
 */
export async function probePreviousWorker(input) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const deployments = await readDeploymentsOrAbsent({ ...input, fetchImpl });

  if (deployments !== null) {
    // Rollback deploys one version at 100%. If traffic is split now, a rollback
    // couldn't put the split back, so stop before apply instead (GKT-2188 review,
    // "automated rollback loses an existing traffic split").
    const live = (deployments[0]?.versions ?? []).filter((v) => Number(v?.percentage) > 0);
    // A manual Worker rollback is how an operator ends a split, so it passes
    // `allowSplit` and records the first version that has traffic, as before.
    if (live.length > 1 && !input.allowSplit) {
      const split = live.map((v) => `${v.version_id} ${v.percentage}%`).join(", ");
      throw new Error(
        `Worker ${input.scriptName} has a traffic split (${split}). ` +
          "Rollback can only restore one version at 100%, so this deploy stops before apply. Move traffic to one version first.",
      );
    }
    const versionId = getLatestDeploymentVersionId(deployments);
    if (!versionId) {
      throw new Error(
        `Worker ${input.scriptName} exists but has no usable deployed version (${deployments.length} deployment(s)). ` +
          "Refusing to record a first deploy, because that would allow cleanup to delete it.",
      );
    }
    return { kind: "existing", versionId };
  }

  const domains = await listCustomDomainsForHostname({ ...input, fetchImpl });
  if (domains.length > 0) {
    const services = domains.map((d) => d.service ?? "unknown").join(", ");
    throw new Error(
      `Worker ${input.scriptName} does not exist, but ${input.hostname} is already attached to: ${services}. ` +
        "Refusing to record a first deploy; resolve the existing custom domain first.",
    );
  }
  return {
    kind: "absent",
    evidence: { workerErrorCode: WORKER_SCRIPT_NOT_FOUND_API_CODE, customDomains: 0 },
  };
}

/**
 * @param {{
 *   accountId?: string,
 *   apiToken?: string,
 *   scriptName?: string,
 *   hostname?: string,
 *   outputPath?: string,
 *   fetchImpl?: typeof fetch,
 *   allowSplit?: boolean,
 * }} [options]
 * @returns {Promise<string | null>} the live version ID, or null on a proven first deploy
 */
export async function captureWorkerVersionId(options = {}) {
  const accountId = options.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = options.apiToken ?? process.env.CLOUDFLARE_API_TOKEN;
  const scriptName = options.scriptName ?? process.env.WORKER_NAME ?? DEFAULT_WORKER_NAME;
  const hostname = options.hostname ?? process.env.WORKER_HOSTNAME ?? DEFAULT_HOSTNAME;

  if (!accountId || !apiToken) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required.");
  }

  const previous = await probePreviousWorker({
    accountId,
    apiToken,
    scriptName,
    hostname,
    fetchImpl: options.fetchImpl,
    allowSplit: options.allowSplit === true,
  });
  const versionId = previous.kind === "existing" ? previous.versionId : null;
  if (options.outputPath) {
    const line = versionId ?? NO_PREVIOUS_WORKER_VERSION;
    // Write atomically so an interrupted run never leaves a partial or empty marker.
    const tmp = `${options.outputPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${line}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, options.outputPath);
  }
  return versionId;
}

const thisFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(thisFile)
) {
  const args = process.argv.slice(2);
  const allowSplit = args.includes("--allow-split");
  const outputPath = args.find((a) => a !== "--allow-split") ?? ".previous-worker-version";
  const versionId = await captureWorkerVersionId({ outputPath, allowSplit });
  if (!versionId) {
    console.log("No previous Worker and no custom domain found (proven first deploy).");
  } else {
    console.log(`Saved previous version ${versionId} to ${outputPath}.`);
  }
}
