#!/usr/bin/env bash
# Restore encrypted bootstrap state from Doppler bootstrap config when local file is absent.
#
# The backup is downloaded to a temporary file next to the state file and only moved
# into place once it is complete and non-empty, so an interrupted run never leaves a
# partial terraform.tfstate behind for the next run to trust (GKT-2188 review).
#
# On a first run (BOOTSTRAP_FIRST_RUN=1) the script continues without state only when
# Doppler positively reports that BOOTSTRAP_STATE_ENCRYPTED does not exist. Any other
# failure (auth, network, outage) stops the run, because starting from empty state
# while a backup exists would make OpenTofu try to recreate live resources.
set -euo pipefail

bootstrap_dir="${1:-infra/bootstrap}"
state_file="$bootstrap_dir/terraform.tfstate"
project="${TF_VAR_doppler_project:-}"
config="${TF_VAR_doppler_bootstrap_config:-bootstrap}"
first_run="${BOOTSTRAP_FIRST_RUN:-}"
secret_name="BOOTSTRAP_STATE_ENCRYPTED"
# Doppler CLI wording for a secret that does not exist
# (DopplerHQ/cli pkg/cmd/secrets.go: "Could not find requested secret: <NAME>").
missing_pattern="Could not find requested secret"

if [ -f "$state_file" ]; then
  exit 0
fi

if [ "$first_run" = "1" ]; then
  if [ -z "$project" ]; then
    echo "BOOTSTRAP_FIRST_RUN=1: no local state; starting without Doppler restore." >&2
    exit 0
  fi
  if ! command -v doppler >/dev/null 2>&1; then
    echo "BOOTSTRAP_FIRST_RUN=1: no local state; Doppler CLI not installed, skipping restore." >&2
    exit 0
  fi
else
  if [ -z "$project" ]; then
    echo "TF_VAR_doppler_project is required to restore bootstrap state (or set BOOTSTRAP_FIRST_RUN=1 for a new bootstrap)." >&2
    exit 1
  fi
  if ! command -v doppler >/dev/null 2>&1; then
    echo "doppler CLI is required to restore bootstrap state (or set BOOTSTRAP_FIRST_RUN=1 for a new bootstrap)." >&2
    exit 1
  fi
fi

umask 077
mkdir -p "$bootstrap_dir"

tmp_state="$(mktemp "$bootstrap_dir/.terraform.tfstate.restore.XXXXXX")"
tmp_err="$(mktemp "$bootstrap_dir/.terraform.tfstate.restore-err.XXXXXX")"
cleanup() {
  rm -f "$tmp_state" "$tmp_err"
}
trap cleanup EXIT

status=0
doppler secrets get "$secret_name" --plain -p "$project" -c "$config" >"$tmp_state" 2>"$tmp_err" || status=$?

if [ "$status" -eq 0 ]; then
  if [ ! -s "$tmp_state" ]; then
    echo "Failed to restore $secret_name from Doppler ($project/$config): the secret is empty." >&2
    exit 1
  fi
  mv -f "$tmp_state" "$state_file"
  echo "Restored bootstrap state from Doppler ($project/$config) to $state_file."
  exit 0
fi

if [ "$first_run" = "1" ] && grep -q "$missing_pattern" "$tmp_err"; then
  echo "BOOTSTRAP_FIRST_RUN=1: Doppler reports no $secret_name in $project/$config; starting without local state." >&2
  exit 0
fi

echo "Failed to restore $secret_name from Doppler ($project/$config)." >&2
if [ "$first_run" = "1" ]; then
  echo "BOOTSTRAP_FIRST_RUN=1 continues without state only when Doppler reports the secret missing; this was a different error, so the run stops." >&2
fi
# Surface Doppler's own error lines (they never contain the secret value).
sed -n '1,5p' "$tmp_err" >&2
exit 1
