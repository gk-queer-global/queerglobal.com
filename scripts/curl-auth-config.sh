#!/usr/bin/env bash
# Write HTTP Basic credentials to a private curl config file, so they never
# appear in curl's argument list (where `ps` or /proc/<pid>/cmdline on the
# same runner could read them). Source this file; it defines functions only.
#
#   set +x  # Disable tracing before expanding arguments at the call site.
#   source scripts/curl-auth-config.sh
#   config=$(curl_auth_config_create "$1" "$pass") || exit 64
#   trap 'curl_auth_config_remove "$config"' EXIT
#   curl -K "$config" https://example.test/
#
# Everything here uses shell builtins (printf, parameter expansion), so the
# secret is never an argument of any child process either.

# Escape a value for a double-quoted string in a curl config file.
# curl reads backslash escapes inside quotes, so backslash and double quote
# must be escaped. Prints the escaped value on stdout.
curl_auth_config_escape() {
  local value=$1
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  printf '%s' "$value"
}

# Create a mode-600 curl config file holding `user = "<user>:<pass>"`.
# Prints the file path on stdout. Fails (status 64) without writing anything
# if a value contains a carriage return or newline, which a Basic Auth header
# cannot carry and a config line cannot hold.
curl_auth_config_create() {
  if [ $# -ne 2 ]; then
    printf '%s\n' "curl_auth_config_create: expected <user> <pass>" >&2
    return 64
  fi
  local nl=$'\n' cr=$'\r'
  case "$1$2" in
    *"$nl"* | *"$cr"*)
      printf '%s\n' "curl_auth_config_create: credentials must not contain line breaks" >&2
      return 64
      ;;
  esac
  case "$1" in
    *:*)
      printf '%s\n' "curl_auth_config_create: the user name must not contain ':'" >&2
      return 64
      ;;
  esac

  local file
  file=$(umask 077 && mktemp -- "${TMPDIR:-/tmp}/curl-auth.XXXXXX") || return 1
  chmod 600 -- "$file" || { rm -f -- "$file"; return 1; }
  if ! printf 'user = "%s"\n' "$(curl_auth_config_escape "$1:$2")" >"$file"; then
    rm -f -- "$file"
    return 1
  fi
  printf '%s\n' "$file"
}

# Remove a config file made by curl_auth_config_create. Safe to call twice
# or with an empty path.
curl_auth_config_remove() {
  if [ -n "${1:-}" ]; then
    rm -f -- "$1"
  fi
}
