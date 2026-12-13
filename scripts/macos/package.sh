#!/usr/bin/env bash
set -euo pipefail
sdk=${1:?Sparkle SDK directory}
host=${2:?Companion executable}
app=${3:?Destination app}
version=${4:?Companion version}
identity=${5:?Signing identity}
: "${SPARKLE_PRIVATE_KEY:?Missing Sparkle signing key}"
: "${GITHUB_REPOSITORY:?Missing release repository}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "$("$host" --version)" = "tabcurb-host $version" ]] || {
  echo "Companion version mismatch" >&2
  exit 1
}
public_key=$(swift -e '
import CryptoKit
import Foundation
guard let value = readLine(), let seed = Data(base64Encoded: value), seed.count == 32 else {
    fatalError("Expected a base64-encoded 32-byte Sparkle signing key")
}
let key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
print(key.publicKey.rawRepresentation.base64EncodedString())
' <<< "$SPARKLE_PRIVATE_KEY")
helper="$app/Contents/Helpers/TabCurb Updater.app"
framework="$helper/Contents/Frameworks/Sparkle.framework"
mkdir "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$helper/Contents/MacOS" "$helper/Contents/Frameworks"
cp "$host" "$app/Contents/MacOS/tabcurb-host"
cp "$sdk/sparkle" "$helper/Contents/MacOS/sparkle"
cp "$sdk/LICENSE" "$app/Contents/Resources/Sparkle-LICENSE.txt"
ditto "$sdk/Sparkle.framework" "$framework"

bundle_info() {
  local plist="$1/Contents/Info.plist"
  plutil -create xml1 "$plist"
  plutil -insert CFBundleIdentifier -string "$2" "$plist"
  plutil -insert CFBundleExecutable -string "$3" "$plist"
  plutil -insert CFBundleName -string "$4" "$plist"
  plutil -insert CFBundlePackageType -string APPL "$plist"
  plutil -insert CFBundleVersion -string "$version" "$plist"
  plutil -insert CFBundleShortVersionString -string "$version" "$plist"
  plutil -insert LSMinimumSystemVersion -string 12.0 "$plist"
  plutil -insert LSUIElement -bool YES "$plist"
}

bundle_info "$helper" com.tabcurb.host.updater sparkle "TabCurb Updater"
bundle_info "$app" com.tabcurb.host tabcurb-host TabCurb
plist="$app/Contents/Info.plist"
plutil -insert SUFeedURL -string "https://github.com/$GITHUB_REPOSITORY/releases/download/v$version/appcast.xml" "$plist"
plutil -insert SUPublicEDKey -string "$public_key" "$plist"
for setting in SUEnableAutomaticChecks SUAutomaticallyUpdate SUVerifyUpdateBeforeExtraction SURequireSignedFeed; do
  plutil -insert "$setting" -bool YES "$plist"
done

sign=(codesign --force --options runtime --sign "$identity")
if [[ "$identity" != - ]]; then
  sign+=(--timestamp --keychain "${KEYCHAIN:?Missing signing keychain}")
fi
# Sign the nested tools inside out so the outer signature seals their identities.
for tool in "$framework"/Versions/B/XPCServices/*.xpc "$framework/Versions/B/Autoupdate" \
            "$framework/Versions/B/Updater.app" "$framework" "$helper" "$app"; do
  "${sign[@]}" "$tool"
done
codesign --verify --deep --strict "$app"
