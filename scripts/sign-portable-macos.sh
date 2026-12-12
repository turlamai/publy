#!/bin/bash
# Sign and notarize an already-staged portable CLI distribution.
set -euo pipefail

if [[ $# != 2 || "$2" != *.dmg ]]; then
  printf 'Usage: %s <staged-cli-directory> <new-package.dmg>\n' "$0" >&2
  exit 2
fi
identity="${PUBLY_MAC_SIGN_IDENTITY:?Set the Developer ID Application identity}"
notary_profile="${PUBLY_MAC_NOTARY_PROFILE:?Set the Apple notary keychain profile name}"
if [[ "$identity" != "Developer ID Application: "* ]]; then
  printf 'A Developer ID Application identity is required.\n' >&2
  exit 2
fi
source_dir="$(cd -- "$1" && pwd -P)"
destination="$(cd -- "$(dirname -- "$2")" && pwd -P)/$(basename -- "$2")"
if [[ -e "$destination" || -L "$destination" || ! -f "$source_dir/PACKAGE.json" ||
      ! -x "$source_dir/runtime/node" || ! -f "$source_dir/skills/publy-publish/SKILL.md" ]]; then
  printf 'Use a staged archive-layout package and a fresh DMG path.\n' >&2
  exit 2
fi
notary_args=(--keychain-profile "$notary_profile")
sign_args=(--sign "$identity")
if [[ -n "${PUBLY_MAC_NOTARY_KEYCHAIN:-}" ]]; then
  notary_args+=(--keychain "$PUBLY_MAC_NOTARY_KEYCHAIN")
  sign_args+=(--keychain "$PUBLY_MAC_NOTARY_KEYCHAIN")
fi
# Check the credentials before any signing or Apple upload.
xcrun notarytool history "${notary_args[@]}" --output-format json >/dev/null

work="$(mktemp -d "${TMPDIR:-/tmp}/publy-mac-sign.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/image"
ditto "$source_dir" "$work/image/Publy CLI"
package="$work/image/Publy CLI"

while IFS= read -r -d '' file; do
  codesign --force "${sign_args[@]}" --timestamp --options runtime "$file"
  codesign --verify --strict "$file"
done < <(find "$package/app" -type f \( -name '*.node' -o -name '*.dylib' \) -print0)

cat > "$work/node-entitlements.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
</dict>
</plist>
PLIST
codesign --force "${sign_args[@]}" --timestamp --options runtime --entitlements "$work/node-entitlements.plist" "$package/runtime/node"
codesign --verify --strict "$package/runtime/node"
"$package/runtime/node" "$(dirname -- "$0")/verify-portable-first-run.mjs" "$package"

image="$work/Publy-CLI.dmg"
hdiutil create -quiet -format UDZO -volname "Publy CLI" -srcfolder "$work/image" "$image"
codesign "${sign_args[@]}" --timestamp "$image"
if ! xcrun notarytool submit "$image" "${notary_args[@]}" --wait --output-format json > "$work/notary-result.json" ||
   [[ "$(plutil -extract status raw -o - "$work/notary-result.json")" != Accepted ]]; then
  cat "$work/notary-result.json" >&2
  exit 1
fi
xcrun stapler staple "$image"
xcrun stapler validate "$image"
codesign --verify --strict "$image"
spctl --assess --type open --context context:primary-signature "$image"
mv -n -- "$image" "$destination"
if [[ -e "$image" ]]; then
  printf 'Output already exists.\n' >&2
  exit 1
fi
shasum -a 256 "$destination"
