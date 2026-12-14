import path from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of this project (coming-soon/). */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Absolute path of the repository root that holds .github/workflows. */
export const REPOSITORY_ROOT = path.resolve(PROJECT_ROOT, "..");

/**
 * The production deploy workflow. It lives at the repository root because
 * GitHub only reads workflows there; this project sits in coming-soon/ so the
 * existing site at the root is not replaced (GKT-2188).
 */
export const DEPLOY_WORKFLOW_PATH = path.join(
  REPOSITORY_ROOT,
  ".github/workflows/coming-soon-deploy-production.yml",
);
