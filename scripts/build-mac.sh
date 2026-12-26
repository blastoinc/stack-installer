#!/usr/bin/env bash
# Build and sign the Mac packages. Retry when Apple's timestamp server does not answer.
set -euo pipefail

attempt=1
max=3
delay=5
log=$(mktemp)
trap 'rm -f "$log"' EXIT

while true; do
  if npm run build -- "$@" 2>&1 | tee "$log"; then
    exit 0
  fi
  if (( attempt >= max )) || ! grep -qiE 'timestamp was expected|timestamp service' "$log"; then
    exit 1
  fi
  echo "Apple's timestamp server did not answer. Retrying in ${delay} seconds (attempt ${attempt} of ${max})." >&2
  sleep "$delay"
  delay=$((delay * 2))
  attempt=$((attempt + 1))
done
