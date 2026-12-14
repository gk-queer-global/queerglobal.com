#!/usr/bin/env bash
# Stand-in for the Doppler CLI in local smoke tests. It never contacts Doppler.
# Every call is logged to $DOPPLER_STUB_LOG. `secrets get` answers the way the real
# CLI does for a secret that does not exist (DopplerHQ/cli pkg/cmd/secrets.go), so a
# first-run restore continues without state. Anything else fails loudly, so a test
# that starts needing another Doppler call finds out instead of reaching the real one.
set -euo pipefail
echo "$*" >>"${DOPPLER_STUB_LOG:?DOPPLER_STUB_LOG must be set}"
if [ "${1:-}" = "secrets" ] && [ "${2:-}" = "get" ]; then
  echo "Doppler Error: Could not find requested secret: ${3:-}" >&2
  exit 1
fi
echo "doppler stand-in: unexpected call: $*" >&2
exit 2
