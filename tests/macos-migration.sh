#!/usr/bin/env bash
# Probe the public feed with the original clients. Never install into the user's profile.
set -euo pipefail
repo=marcusgrando/tabcurb
mkdir -p "$HOME/.cache/tabcurb"
work=$(mktemp -d "$HOME/.cache/tabcurb/migration-test.XXXXXXXX")
trap 'rm -rf "$work"' EXIT

gh release download sparkle -R "$repo" -p appcast.xml -D "$work"
cmp scripts/macos/migration/appcast.xml "$work/appcast.xml"
for version in 0.13.3 0.13.4; do
  gh release download "v$version" -R "$repo" -p TabCurb-macos.zip -D "$work/$version"
done
cd "$work"
shasum -a 256 -c - <<'SUMS'
f8a2a1444e83043642977fe582e12e58e6425c8666276584bee7b83d53eacf7b  0.13.3/TabCurb-macos.zip
cd47ebe2dc0094d7c7c4916b4caba333c8fde236eb6622819a0688dc0ee0e910  0.13.4/TabCurb-macos.zip
SUMS
for version in 0.13.3 0.13.4; do
  ditto -x -k "$version/TabCurb-macos.zip" "$version"
  codesign --verify --deep --strict "$version/TabCurb.app"
done

probe() {
  local app="$work/$1/TabCurb.app"
  shift
  "$app/Contents/Helpers/TabCurb Updater.app/Contents/MacOS/sparkle" "$app" \
    --probe --user-agent-name TabCurb --verbose "$@"
}

# The old app must find an update without a channel or feed override.
probe 0.13.3
result=0
probe 0.13.4 --feed-url "https://github.com/$repo/releases/download/sparkle/appcast.xml" || result=$?
test "$result" = 4 # No newer version on the shared feed.
probe 0.13.4 --feed-url "https://github.com/$repo/releases/download/v0.14.0/appcast.xml" --channels v0.14.0
