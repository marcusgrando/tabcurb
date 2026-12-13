#!/usr/bin/env bash
# This test uses an ephemeral signing key and never touches the user's installed app.
set -euo pipefail
sdk=${1:?Sparkle SDK directory}
host=${2:?Path to test host}
mkdir -p "$HOME/.cache/tabcurb"
work=$(mktemp -d "$HOME/.cache/tabcurb/package-test.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
export SPARKLE_PRIVATE_KEY
SPARKLE_PRIVATE_KEY=$(openssl rand -base64 32)
export GITHUB_REPOSITORY=example/tabcurb
version=$("$host" --version | cut -d ' ' -f2)
app="$work/TabCurb.app"
archive="$work/TabCurb-macos.zip"
feed="$work/appcast.xml"
bash scripts/macos/package.sh "$sdk" "$host" "$app" "$version" -
codesign --verify --deep --strict --verbose=2 "$app"
plist="$app/Contents/Info.plist"
test "$(plutil -extract CFBundleIdentifier raw "$plist")" = com.tabcurb.host
test "$(plutil -extract CFBundleVersion raw "$plist")" = "$version"
test "$(plutil -extract SUFeedURL raw "$plist")" = "https://github.com/example/tabcurb/releases/download/v$version/appcast.xml"
test "$(plutil -extract SUPublicEDKey raw "$plist" | base64 -D | wc -c)" -eq 32
for setting in SUEnableAutomaticChecks SUAutomaticallyUpdate SUVerifyUpdateBeforeExtraction SURequireSignedFeed; do
  test "$(plutil -extract "$setting" raw "$plist")" = true
done
test -x "$app/Contents/Helpers/TabCurb Updater.app/Contents/MacOS/sparkle"
bash scripts/macos/archive.sh "$sdk" "$app" "$version"
"$sdk/bin/sign_update" --verify --ed-key-file - "$feed" <<< "$SPARKLE_PRIVATE_KEY"
test "$(xmllint --xpath 'string(//item/*[local-name()="channel"])' "$feed")" = "v$version"
test "$(xmllint --xpath 'string(//item/*[local-name()="version"])' "$feed")" = "$version"
sig=$(xmllint --xpath 'string(//enclosure/@*[local-name()="edSignature"])' "$feed")
test -n "$sig"
"$sdk/bin/sign_update" --verify --ed-key-file - "$archive" "$sig" <<< "$SPARKLE_PRIVATE_KEY"
test "$(xmllint --xpath 'string(//enclosure/@url)' "$feed")" = "https://github.com/example/tabcurb/releases/download/v$version/TabCurb-macos.zip"
test "$(xmllint --xpath 'string(//enclosure/@length)' "$feed")" = "$(stat -f %z "$archive")"
sed 's|<title>TabCurb</title>|<title>Changed</title>|' "$feed" > "$work/changed.xml"
cp "$archive" "$work/changed.zip"
printf x >> "$work/changed.zip"
if "$sdk/bin/sign_update" --verify --ed-key-file - "$work/changed.xml" <<< "$SPARKLE_PRIVATE_KEY" ||
   "$sdk/bin/sign_update" --verify --ed-key-file - "$work/changed.zip" "$sig" <<< "$SPARKLE_PRIVATE_KEY"; then
  echo "Sparkle accepted modified contents" >&2
  exit 1
fi
ditto -x -k "$archive" "$work/unpacked"
codesign --verify --deep --strict "$work/unpacked/TabCurb.app"
echo "Signed appcast and package verified"
bash tests/macos-install.sh "$work" "$version"
home="$work/uninstall"
app_dir="$home/Library/Application Support/TabCurb"
mkdir -p "$app_dir/backups"
mv "$work/unpacked/TabCurb.app" "$app_dir/"
echo keep > "$app_dir/backups/session.json"
printf '{"cmd":"uninstall_host"}' | perl -0777 -ne 'print pack("V", length), $_' |
  HOME="$home" "$app_dir/TabCurb.app/Contents/MacOS/tabcurb-host" | tail -c +5 | jq -e '.ok and (.warnings | length == 0)' >/dev/null
test ! -e "$app_dir/TabCurb.app"
test -f "$app_dir/backups/session.json"
