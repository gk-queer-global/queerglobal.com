#!/usr/bin/env bash
# Local smoke test, not a real apply: preflight against stand-in API responses,
# a real `tofu init` (downloads providers, no backend), then the mock_provider test.
# Nothing is created in Cloudflare, GitHub, or Doppler.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

marker="$work/preflight.ok"
export BOOTSTRAP_FIRST_RUN=1

mkdir -p "$work/bootstrap"
cp -a "$root/infra/bootstrap/." "$work/bootstrap/"
rm -f "$work/bootstrap/terraform.tfstate" "$work/bootstrap/terraform.tfstate.backup"
rm -rf "$work/bootstrap/.terraform"

export TF_VAR_github_token=ghp_mock_bootstrap_token_000000000000
export TF_VAR_doppler_management_token=dp.pt.mock_management_token_000000000000
export TF_VAR_doppler_project=queerglobal
export TF_VAR_doppler_config=prd
export TF_VAR_doppler_bootstrap_config=bootstrap
export TF_VAR_bootstrap_state_passphrase=mock-bootstrap-passphrase-for-ci

node "$root/scripts/test-helpers/bootstrap-e2e-preflight.mjs" "$marker"
test -f "$marker"

# Never read the real Doppler backup from a test, even if the CLI is logged in.
# bootstrap-tofu-init.sh reloads the committed Doppler project before it restores,
# so blanking the project is not enough (GKT-2188 review). For the rest of this test
# `doppler` is a stand-in with no token, its own config folder and home, and the
# real CLI is not on the path ahead of it.
stub_bin="$work/doppler-stub-bin"
mkdir -p "$stub_bin" "$work/doppler-home" "$work/doppler-config"
cp "$root/scripts/test-helpers/doppler-isolated-stub.sh" "$stub_bin/doppler"
chmod +x "$stub_bin/doppler"
export PATH="$stub_bin:$PATH"
export DOPPLER_STUB_LOG="$work/doppler-calls.log"
export DOPPLER_CONFIG_DIR="$work/doppler-config"
unset DOPPLER_TOKEN DOPPLER_PROJECT DOPPLER_CONFIG
test "$(command -v doppler)" = "$stub_bin/doppler"

HOME="$work/doppler-home" bash "$root/scripts/bootstrap-tofu-init.sh" "$work/bootstrap"
test ! -f "$work/bootstrap/terraform.tfstate" || { echo "the smoke test restored a state file" >&2; exit 1; }

log="$work/first-apply-e2e.log"
tofu -chdir="$work/bootstrap" test -filter=mock.tofutest.hcl -concise -no-color 2>&1 | tee "$log"

grep -q 'run "plan_mock"... pass' "$log"
grep -q 'Success!' "$log"

echo "OK bootstrap smoke test passed (stand-in preflight, real init, mock plan; no real apply)."
