#!/usr/bin/env bash
# Fail CI when a credential-looking value or a tracked environment file is
# found. Only the file, line and rule are printed — never the matched value,
# so a real secret is not copied into the build log.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

fail=0

report() {
  local file="$1" line="$2" rule="$3"
  echo "::error file=${file},line=${line}::${rule}"
  fail=1
}

# Files that intentionally contain a credential marker as parser code rather
# than as key material. Keep this list as small as possible.
is_allowlisted() {
  local file="$1" rule="$2"
  case "$file:$rule" in
    apps/web/lib/google-play.ts:Private\ key\ block) return 0 ;;
    *) return 1 ;;
  esac
}

mapfile -t files < <(git ls-files -co --exclude-standard)

if [ "${#files[@]}" -eq 0 ]; then
  echo "No files to scan."
  exit 0
fi

# 1. Environment files must never be tracked (examples are allowed).
for file in "${files[@]}"; do
  case "$file" in
    .env.example|.env.sample|.env.template|*/.env.example|*/.env.sample|*/.env.template)
      continue
      ;;
    .env|.env.*|*/.env|*/.env.*)
      report "$file" 1 "Environment file is tracked; remove it from git and rotate its secrets"
      ;;
  esac
done

# 2. Credential-shaped strings.
scan() {
  local rule="$1" pattern="$2"
  local output
  output="$(grep -HnIE "$pattern" "${files[@]}" 2>/dev/null || true)"
  while IFS= read -r match; do
    [ -z "$match" ] && continue
    local file="${match%%:*}"
    local rest="${match#*:}"
    local line="${rest%%:*}"
    is_allowlisted "$file" "$rule" && continue
    report "$file" "$line" "$rule"
  done <<< "$output"
}

scan "Private key block" 'BEGIN (RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY'
scan "Service-account private_key field" '"private_key"[[:space:]]*:[[:space:]]*"-----BEGIN'
scan "Google API key" 'AIza[0-9A-Za-z_-]{35}'
scan "Groq API key" 'gsk_[0-9A-Za-z]{20,}'
scan "OpenAI-style secret key" 'sk-[0-9A-Za-z]{32,}'
scan "GitHub personal access token" 'gh[pousr]_[0-9A-Za-z]{36,}'
scan "Slack token" 'xox[baprs]-[0-9A-Za-z-]{10,}'
scan "AWS access key id" 'AKIA[0-9A-Z]{16}'
scan "Supabase service-role assignment" 'SUPABASE_SERVICE_ROLE_KEY[[:space:]]*=[[:space:]]*["'"'"']?eyJ'

if [ "$fail" -ne 0 ]; then
  echo "Secret scan failed. Remove the value, rotate the credential, and purge it from history."
  exit 1
fi

echo "Secret scan passed."
