#!/usr/bin/env bash
# Notarize and staple the signed Mac app and disk image. docs/CODE_SIGNING.md explains the settings.
set -euo pipefail

app=$(echo dist/mac*/"Blasto Stack.app")
dmg=$(echo dist/*.dmg)
[[ -d "$app" ]] || { echo "Expected one signed app bundle." >&2; exit 1; }
[[ -f "$dmg" ]] || { echo "Expected one disk image." >&2; exit 1; }

key="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/apple-api-key.p8"
if [[ ! -f "$key" ]]; then
  printf '%s\n' "$APPLE_API_KEY_P8" > "$key"
  chmod 600 "$key"
fi

details=$(codesign --display --verbose=4 "$app" 2>&1)
grep -F "TeamIdentifier=${APPLE_TEAM_ID}" <<< "$details" >/dev/null || {
  echo "The app is not signed for APPLE_TEAM_ID." >&2
  exit 1
}
grep -E 'flags=.*runtime' <<< "$details" >/dev/null || {
  echo "The app signature is missing the hardened runtime." >&2
  exit 1
}
grep -q '^Timestamp=' <<< "$details" || {
  echo "The app signature has no secure timestamp." >&2
  exit 1
}

credentials=(--key "$key" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER_ID")
submit() {
  local target=$1 label=$2
  local result
  result=$(mktemp)
  if ! xcrun notarytool submit "$target" "${credentials[@]}" --wait --timeout 30m --output-format json > "$result"; then
    cat "$result" >&2
    echo "Apple notarization of the ${label} did not finish." >&2
    exit 1
  fi
  if [[ "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["status"])' "$result")" != Accepted ]]; then
    xcrun notarytool log "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$result")" "${credentials[@]}" >&2 || true
    echo "Apple rejected the ${label}. Read the notarization log above." >&2
    exit 1
  fi
}

zip="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/Blasto-Stack-app.zip"
ditto -c -k --keepParent "$app" "$zip"
submit "$zip" "app"
xcrun stapler staple "$app"

# electron-builder wrote the ZIP and DMG before the ticket was stapled. Rebuild both from the stapled app.
appdir=$(dirname "$app")
rm -f dist/*.zip dist/*.dmg dist/*.blockmap
bash "$(dirname "$0")/build-mac.sh" --mac dmg zip --prepackaged "$appdir" -c.forceCodeSigning=true -c.mac.notarize=false

dmg=$(echo dist/*.dmg)
archive=$(echo dist/*.zip)
[[ -f "$dmg" ]] || { echo "Expected one disk image after stapling." >&2; exit 1; }
[[ -f "$archive" ]] || { echo "Expected one ZIP archive after stapling." >&2; exit 1; }

submit "$dmg" "disk image"
xcrun stapler staple "$dmg"

codesign --verify --deep --strict --verbose=2 "$app"
xcrun stapler validate "$app"
xcrun stapler validate "$dmg"
spctl --assess --type execute --verbose=2 "$app"

extracted="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/stapled-zip"
rm -rf "$extracted"
mkdir -p "$extracted"
ditto -x -k "$archive" "$extracted"
echo "Contents of the extracted rebuilt ZIP:"
find "$extracted" -maxdepth 2 -print
zipped=$(find "$extracted" -maxdepth 2 -name '*.app' -type d | sed -n '1p')
[[ -n "$zipped" && -d "$zipped" ]] || { echo "The rebuilt ZIP does not contain the app." >&2; exit 1; }
codesign --verify --deep --strict --verbose=2 "$zipped"
xcrun stapler validate "$zipped"
