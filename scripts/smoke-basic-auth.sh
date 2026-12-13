#!/usr/bin/env bash
# Smoke-test a basic-auth gated static site (Cloudflare Pages middleware).
#
# Usage: smoke-basic-auth.sh <base-url>
#
# Env:
#   BASIC_AUTH_USER / BASIC_AUTH_PASS  credentials for authorized requests (required)
#   SMOKE_PATHS      space-separated paths (default "/ /aboutus/ /blog/")
#
# The credentials go to curl through a mode-600 config file (`curl -K`) that
# is deleted on exit, never as a command-line argument (GKT-1658).
set +x
set -euo pipefail

export -n BASIC_AUTH_USER BASIC_AUTH_PASS
script=$(realpath -- "${BASH_SOURCE[0]}")
HERE=$(dirname -- "$script")
# shellcheck source=scripts/curl-auth-config.sh
. "$HERE/curl-auth-config.sh"

usage() { echo "usage: $0 <base-url>" >&2; exit 64; }
if [ $# -ne 1 ]; then usage; fi
BASE=${1%/}
: "${BASIC_AUTH_USER:?BASIC_AUTH_USER is required}"
: "${BASIC_AUTH_PASS:?BASIC_AUTH_PASS is required}"
PATHS=${SMOKE_PATHS:-"/ /aboutus/ /blog/"}

log() { printf '%s\n' "$*" >&2; }

check_status() {
  local url=$1 want=$2 auth_config=$3
  local code
  if [ -n "$auth_config" ]; then
    code=$(curl -sS -o /dev/null -w '%{http_code}' -K "$auth_config" --retry 5 --retry-delay 3 --retry-all-errors "$url")
  else
    code=$(curl -sS -o /dev/null -w '%{http_code}' --retry 5 --retry-delay 3 --retry-all-errors "$url")
  fi
  if [ "$code" != "$want" ]; then
    log "::error::expected HTTP $want for $url (got $code)"
    return 1
  fi
  log "ok HTTP $want $url"
}

auth_dir=$(umask 077 && mktemp -d -- "${TMPDIR:-/tmp}/smoke.XXXXXX")
# Invoked indirectly by the EXIT trap below.
# shellcheck disable=SC2329
cleanup() {
  local status=$?
  set +f  # Expand the private cleanup pattern even under bash -f.
  if ! rm -f -- "$auth_dir"/curl-auth.* || ! rmdir -- "$auth_dir"; then
    log "::error::temporary login cleanup failed"
    if [ "$status" -eq 0 ]; then status=1; fi
  fi
  exit "$status"
}
trap 'cleanup' EXIT
auth_config=$(TMPDIR="$auth_dir" curl_auth_config_create "$BASIC_AUTH_USER" "$BASIC_AUTH_PASS") || exit $?
failed=0

for path in $PATHS; do
  url="$BASE$path"
  check_status "$url" 401 "" || failed=1
  check_status "$url" 200 "$auth_config" || failed=1
done

home_body=$(curl -sS -K "$auth_config" --retry 5 --retry-delay 3 --retry-all-errors "$BASE/")
if ! grep -qi '<html' <<<"$home_body"; then
  log "::error::authorized GET $BASE/ did not return HTML"
  failed=1
else
  log "ok authorized home page contains HTML"
fi

exit "$failed"
