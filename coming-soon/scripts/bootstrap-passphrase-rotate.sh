#!/usr/bin/env bash
# Re-encrypt bootstrap state with a new passphrase (TF_ENCRYPTION two-hop rotation).
# Tracing stays off: this script holds both passphrases.
{ set +x; } 2>/dev/null
set -euo pipefail

# shellcheck source=scripts/bootstrap-committed-env.sh
. "$(cd "$(dirname "$0")/.." && pwd)/scripts/bootstrap-committed-env.sh"

dir="${1:-infra/bootstrap}"

state_file="${dir}/terraform.tfstate"
# The state as it was before rotation, still encrypted with the current passphrase.
# It is the local half of the previous recoverable state/key pair, and it is kept
# until promotion is verified (GKT-2188 review: rotation pairing).
snapshot="${dir}/terraform.tfstate.pre-rotation"
# none: nothing changed yet. rotating: local state may be re-encrypted, Doppler untouched.
# promoting: Doppler's current pair may be mid-change. done: promotion verified.
phase="none"

restore_snapshot() {
  if [ -f "$snapshot" ]; then
    cp -p "$snapshot" "$state_file"
    rm -f "$snapshot"
    echo "Restored ${state_file} from the pre-rotation snapshot; it pairs with the current passphrase again." >&2
  fi
}

on_err() {
  echo "bootstrap-passphrase-rotate.sh failed at line ${1:-?}." >&2
  case "$phase" in
    rotating) restore_snapshot ;;
    promoting)
      echo "Promotion stopped part way. Doppler keeps the previous pair as BOOTSTRAP_STATE_ENCRYPTED_PREVIOUS and BOOTSTRAP_STATE_PASSPHRASE_PREVIOUS," >&2
      echo "and the new passphrase as BOOTSTRAP_STATE_PASSPHRASE_NEXT. Local state (new passphrase) is ${state_file}; the old-passphrase copy is ${snapshot}." >&2
      echo "Re-run the rotation's promote step, or restore the previous pair by hand (infra/bootstrap/README.md, Passphrase rotation)." >&2
      ;;
  esac
}
trap 'on_err $LINENO' ERR

if [ -z "${TF_VAR_bootstrap_state_passphrase:-}" ]; then
  echo "TF_VAR_bootstrap_state_passphrase: current passphrase required (TF_VAR_bootstrap_state_passphrase)" >&2
  exit 1
fi
if [ -z "${TF_VAR_bootstrap_state_passphrase_next:-}" ]; then
  echo "TF_VAR_bootstrap_state_passphrase_next: new passphrase required (TF_VAR_bootstrap_state_passphrase_next)" >&2
  exit 1
fi

if [ ! -f "$state_file" ]; then
  echo "No state at ${state_file}; init and apply before rotating." >&2
  exit 1
fi
if [ -e "$snapshot" ]; then
  echo "A pre-rotation snapshot already exists at ${snapshot}: an earlier rotation did not finish." >&2
  echo "Check which passphrase decrypts ${state_file}, then move the snapshot away before rotating again." >&2
  exit 1
fi

printf 'Type rotate to confirm bootstrap state passphrase rotation: '
read -r confirm
if [ "$confirm" != "rotate" ]; then
  echo "Aborted." >&2
  exit 1
fi

old="$TF_VAR_bootstrap_state_passphrase"
new="$TF_VAR_bootstrap_state_passphrase_next"

hop() {
  local primary=$1
  local secondary=$2
  cat <<HCL
key_provider "pbkdf2" "rotation" {
  passphrase = var.bootstrap_state_passphrase_next
}
method "aes_gcm" "rotation" {
  keys = key_provider.pbkdf2.rotation
}
state {
  method   = method.aes_gcm.${primary}
  enforced = true
  fallback {
    method = method.aes_gcm.${secondary}
  }
}
plan {
  method   = method.aes_gcm.${primary}
  enforced = true
  fallback {
    method = method.aes_gcm.${secondary}
  }
}
HCL
}

umask 077
cp -p "$state_file" "$snapshot"
phase="rotating"

TF_ENCRYPTION="$(hop rotation bootstrap)" \
  tofu -chdir="$dir" apply -refresh-only -auto-approve -input=false

TF_VAR_bootstrap_state_passphrase="$new" \
  TF_ENCRYPTION="$(hop bootstrap rotation)" \
  tofu -chdir="$dir" apply -refresh-only -auto-approve -input=false

TF_VAR_bootstrap_state_passphrase="$new"
TF_VAR_bootstrap_state_passphrase_next=""
# The plan only proves the new passphrase decrypts state. -detailed-exitcode returns
# 0 (no changes), 1 (error) or 2 (changes). Drift unrelated to encryption (2) is not a
# rotation failure; an error (1, or anything else) undoes the local re-encryption.
plan_rc=0
tofu -chdir="$dir" plan -detailed-exitcode -input=false >/dev/null || plan_rc=$?
case "$plan_rc" in
  0) ;;
  2) echo "Note: the verification plan shows changes unrelated to encryption; state decrypts with the new passphrase. Review drift with a normal plan." >&2 ;;
  *)
    echo "Verification plan with the new passphrase failed (exit ${plan_rc}); undoing the local re-encryption." >&2
    restore_snapshot
    exit 1
    ;;
esac

old_out="$(TF_VAR_bootstrap_state_passphrase="$old" TF_VAR_bootstrap_state_passphrase_next="" \
  tofu -chdir="$dir" show -no-color 2>&1)" && {
  echo "Old passphrase still decrypts state; rotation failed." >&2
  restore_snapshot
  exit 1
}
if ! grep -q 'decryption failed' <<<"$old_out"; then
  echo "Old-passphrase check failed for an unexpected reason:" >&2
  printf '%s\n' "$old_out" >&2
  restore_snapshot
  exit 1
fi

export TF_VAR_bootstrap_state_passphrase="$new"
export TF_VAR_bootstrap_state_passphrase_next=""

if [ "${BOOTSTRAP_ROTATE_PROMOTE_DOPPLER:-}" = "1" ]; then
  : "${TF_VAR_doppler_project:?TF_VAR_doppler_project required to promote passphrases in Doppler}"
  config="${TF_VAR_doppler_bootstrap_config:-bootstrap}"
  printf 'Type promote to back up the re-encrypted state and make the new passphrase current in Doppler (%s/%s): ' \
    "$TF_VAR_doppler_project" "$config"
  read -r confirm_promote
  if [ "$confirm_promote" != "promote" ]; then
    echo "Promotion skipped. State is re-encrypted locally; back it up and promote BOOTSTRAP_STATE_PASSPHRASE_NEXT by hand." >&2
    echo "The old-passphrase copy stays at ${snapshot} until you do." >&2
    exit 1
  fi
  # Read and compare NEXT before any Doppler write (no concurrent pipe): a mismatch or a
  # failed get must leave the Doppler backup and passphrase untouched.
  next_from_doppler="$(doppler secrets get BOOTSTRAP_STATE_PASSPHRASE_NEXT --plain \
    -p "$TF_VAR_doppler_project" -c "$config")"
  if [ "$next_from_doppler" != "$new" ]; then
    echo "BOOTSTRAP_STATE_PASSPHRASE_NEXT in Doppler does not match the passphrase the state was re-encrypted with; not promoting. Undoing the local re-encryption." >&2
    restore_snapshot
    exit 1
  fi
  # Keep the previous recoverable pair before the current one changes. Every value goes
  # on stdin, never argv. If either write fails, nothing current has changed yet, so the
  # local re-encryption is undone and the operator is back where they started.
  if ! doppler secrets set BOOTSTRAP_STATE_ENCRYPTED_PREVIOUS -p "$TF_VAR_doppler_project" -c "$config" <"$snapshot" \
    || ! printf '%s' "$old" | doppler secrets set BOOTSTRAP_STATE_PASSPHRASE_PREVIOUS -p "$TF_VAR_doppler_project" -c "$config"; then
    echo "Could not save the previous state/key pair in Doppler; the current pair is unchanged. Undoing the local re-encryption." >&2
    restore_snapshot
    exit 1
  fi
  # From here the current pair changes in two writes. Between them the PREVIOUS pair
  # (old state, old key) and the NEXT key with the local state (new key) stay recoverable.
  phase="promoting"
  bash "$(dirname "$0")/bootstrap-state-backup.sh" "$dir"
  printf '%s' "$next_from_doppler" | doppler secrets set BOOTSTRAP_STATE_PASSPHRASE \
    -p "$TF_VAR_doppler_project" -c "$config"
  unset next_from_doppler
  # Read back both halves of the current pair before dropping anything.
  current_pass="$(doppler secrets get BOOTSTRAP_STATE_PASSPHRASE --plain -p "$TF_VAR_doppler_project" -c "$config")"
  if [ "$current_pass" != "$new" ]; then
    unset current_pass
    echo "Read-back: BOOTSTRAP_STATE_PASSPHRASE is not the new passphrase." >&2
    on_err "$LINENO"
    exit 1
  fi
  unset current_pass
  if ! cmp -s "$state_file" <(doppler secrets get BOOTSTRAP_STATE_ENCRYPTED --plain -p "$TF_VAR_doppler_project" -c "$config"); then
    echo "Read-back: BOOTSTRAP_STATE_ENCRYPTED does not match the re-encrypted local state." >&2
    on_err "$LINENO"
    exit 1
  fi
  phase="done"
  rm -f "$snapshot"
  if ! doppler secrets delete BOOTSTRAP_STATE_PASSPHRASE_NEXT -p "$TF_VAR_doppler_project" -c "$config" --yes; then
    echo "Warning: could not delete BOOTSTRAP_STATE_PASSPHRASE_NEXT. The current pair is verified; delete NEXT by hand." >&2
  fi
  echo "The previous pair stays in Doppler as BOOTSTRAP_STATE_ENCRYPTED_PREVIOUS and BOOTSTRAP_STATE_PASSPHRASE_PREVIOUS until the next rotation replaces it."
else
  echo "Doppler not promoted. The old-passphrase copy stays at ${snapshot}; delete it after you promote the new passphrase."
fi

echo "Rotation complete: state re-encrypted with the new passphrase; the old passphrase is rejected."
