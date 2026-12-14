# OpenTofu: queerglobal.grandkru.com

This stack deploys the coming-soon Worker (`public/` assets) and attaches the
custom domain `queerglobal.grandkru.com` in the `grandkru.com` zone.

Production deploys run from `.github/workflows/coming-soon-deploy-production.yml`
(at the repository root) after
merge to `main`, with GitHub Environment `production` approval.

## Bootstrap (required before first merge)

Run [bootstrap/](bootstrap/README.md) once to create:

- GitHub **production** environment with required reviewers, **main-only** branch policy, and **no admin bypass**
- GitHub environment secret **DOPPLER_TOKEN** (only secret stored in GitHub)
- Cloudflare **R2 bucket**, scoped **R2 API token**, and **deploy API token**
- Doppler **production** secrets (`CLOUDFLARE_*`, `TF_STATE_*`, `AWS_*`)

The deploy workflow refuses to run if the production environment has no
reviewers, allows admins to bypass protection, or is not limited to **main** only
(`scripts/verify-production-environment.mjs`).

## Secrets and variables (Doppler)

Inject these with [Doppler](https://www.doppler.com/) (preferred) or your
secret store. Do not commit account IDs or API tokens to this repo.

| Name | Used by |
|------|---------|
| `CLOUDFLARE_API_TOKEN` | OpenTofu Cloudflare provider, rollback script |
| `CLOUDFLARE_ACCOUNT_ID` | Deploy workflow, rollback script, R2 endpoint hostname |
| `DOPPLER_TOKEN` | GitHub Actions only (set by bootstrap; not in Doppler) |
| `TF_STATE_BUCKET`, `TF_STATE_KEY`, `TF_STATE_REGION` | Remote state bucket and object key |
| `TF_STATE_ENDPOINT` | S3 API endpoint (Cloudflare R2) |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Scoped R2 credentials (bootstrap writes to Doppler) |

OpenTofu reads `cloudflare_account_id` from `TF_VAR_cloudflare_account_id`,
which CI sets from `CLOUDFLARE_ACCOUNT_ID` in Doppler.

Optional OpenTofu variables (defaults in `variables.tf`):

- `worker_name` (default `queerglobal-grandkru`)
- `hostname` (default `queerglobal.grandkru.com`)
- `zone_name` (default `grandkru.com`)

## Remote state (Cloudflare R2)

State is stored remotely so GitHub Actions and anyone running deploys use the
same state file.

Bootstrap writes these into the Doppler production config:

1. `TF_STATE_BUCKET`: R2 bucket name.
2. `TF_STATE_KEY`: object key (default `queerglobal-grandkru/terraform.tfstate`).
3. `TF_STATE_REGION`: `auto` for R2.
4. `TF_STATE_ENDPOINT`:
   `https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com`
5. `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`: scoped R2 token (not account-wide R2 write).

The GitHub deploy workflow loads them from Doppler and writes `backend.hcl` for OpenTofu init.
See `backend.hcl.example`.

Production state is only read or written by the gated deploy workflow, which loads these values from Doppler inside its own steps. There is no local command that uses production credentials, and none of these values are typed or exported by hand.

Local validation without remote state:

```bash
tofu -chdir=infra init -backend=false
tofu -chdir=infra validate
tofu -chdir=infra/bootstrap init -backend=false
tofu -chdir=infra/bootstrap validate
tofu fmt -check -recursive infra/
tofu -chdir=infra test
TF_VAR_bootstrap_state_passphrase=mock-bootstrap-passphrase-for-ci tofu -chdir=infra/bootstrap test
```

## Production apply (CI)

Normal deploys run **OpenTofu plan** then **apply** in GitHub Actions: `run-infra-tofu-plan.sh` writes a plan and stamps it with `GITHUB_RUN_ID`; `run-infra-tofu-apply.sh` refuses to apply unless the stamp matches the current run. The deploy job requires the **production** environment (manual approval).

### Traffic splits

Rollback deploys one version at 100%. If the Worker's traffic is split across versions when a deploy or release redeploy starts, the capture step stops before plan and apply, because a rollback couldn't put the split back. Move traffic to one version first (for example with the manual Worker rollback).

### When the apply itself fails

A failed apply can still change production. OpenTofu may publish the new Worker version and then fail on the custom domain. The step **Recover from a failed apply** runs only in that case. It reads what the Worker serves now and compares it with the version captured before apply (`scripts/apply-failure-recovery.mjs`):

- The captured version is still live: nothing on the Worker changed, and no write is sent.
- A different version is live: it deploys the captured version at 100% and reads the deployments back to confirm it.
- First deploy (the capture step wrote the first-deploy marker): it runs `run-infra-first-deploy-cleanup.sh`, which destroys only what OpenTofu recorded in state and checks each identity first.
- Anything it can't explain (an empty capture file, a Worker that existed and is now gone, a deployment with no usable version, an API error) stops the step with an error and changes nothing. Recover by hand from the job log.

The job still fails, because the apply failed. Manual check: `npm test` runs the module's unit and stand-in Cloudflare tests and runs this step's shell body with stand-in `doppler`, `node` and `bash` commands.

## No local apply

There is no break-glass apply script. `scripts/run-infra-tofu-apply.sh` applies only a plan that `scripts/run-infra-tofu-plan.sh` wrote and stamped earlier in the same workflow run, inside a job that needs the **production** environment approval. Run without that stamped plan, it refuses before calling OpenTofu.

The stamp stops the scripts from being used outside the gated workflow by mistake. It is not a security boundary: anyone holding the production credentials could run OpenTofu directly. The real boundary is that those credentials live only in the Doppler `prd` config, read by the `DOPPLER_TOKEN` in the protected **production** environment. If GitHub Actions is unavailable, production changes wait until it is back, unless Mark approves a specific manual change.

Do not attach `queerglobal.com` from this stack.

## Manual Worker rollback and release redeploy

In GitHub Actions, run **Deploy production** via **Run workflow** and approve the **production** environment for the rollback or redeploy job:

- `rollback_version_id`: Cloudflare Workers version UUID (fast Worker rollback). Runs `npm test` in a dedicated job first, then rollback after approval.
- `rollback_release_tag`: Git tag from a prior deploy (OpenTofu redeploy). A release tag only proves its commit is on `main`, not that the release passed, so the job runs the release commit's own `npm test` and OpenTofu mock tests before plan. The release is checked out into its own folder (`release-checkout/`), where its tests, plan and apply run. Version capture, the smoke check (with `--public-dir` pointing at the release's `public/`, so it expects the release's page revision), the Activism check and failed-redeploy recovery run from the workflow checkout, the reviewed revision the job was dispatched from. An older tag's helpers, missing or different, never decide how a failed redeploy is undone. Plan/apply still use the CI plan stamp.

Both paths record the Worker version that is live before they start and check the site afterwards. If the operation or the check fails, the job puts the recorded version back and reads the deployments to confirm it (`scripts/apply-failure-recovery.mjs`), then still fails:

- Worker rollback: the check is `check-production-site.mjs --any-revision`, which checks status, host, no redirects and the exact title, but not the page revision, since this checkout can't know an older version's revision. It refuses to start when no Worker exists. It may start over a traffic split (ending one is a reason to run it); a failed check then restores the first version that had traffic at 100%, not the split.
- Release redeploy: the check is the full smoke test with the release's revision. A failed apply or smoke test restores the recorded version, or runs the first-deploy cleanup on a proven first deploy. A failed Activism check does not restore anything, so an unrelated outage can't undo a redeploy. Restoring the Worker version doesn't undo an infra change the release made to the custom domain; that shows in the job's plan output.
- The redeploy runs the release's own scripts, so the restore step needs a tag made by this workflow after this change merges. No `release/` tags exist yet.
