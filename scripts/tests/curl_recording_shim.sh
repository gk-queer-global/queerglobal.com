#!/usr/bin/env bash
# Test-only stand-in for curl (GKT-1658). Records each argument list, and the
# mode of any -K config file, to $CURL_SHIM_LOG (fields split by 0x1f), then
# runs the real curl at $REAL_CURL. test_smoke_basic_auth.py links it as
# `curl` on PATH to see what a process listing on the runner would show.
set -euo pipefail
{
  if [[ ${BASIC_AUTH_USER+x} || ${BASIC_AUTH_PASS+x} ]]; then printf 'INHERITED\n'; fi
  printf 'ARGV'
  for a in "$@"; do printf '\x1f%s' "$a"; done
  printf '\n'
  prev=
  for a in "$@"; do
    if [ "$prev" = "-K" ]; then
      printf 'CONFIG\x1f%s\x1f%s\n' "$a" "$(python3 -c 'import os, stat, sys; print(format(stat.S_IMODE(os.stat(sys.argv[1]).st_mode), "o"))' "$a")"
    fi
    prev=$a
  done
} >>"$CURL_SHIM_LOG"
exec "$REAL_CURL" "$@"
