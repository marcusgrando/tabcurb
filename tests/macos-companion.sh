#!/usr/bin/env bash
# Run against a release-configured test binary with an isolated macOS home.
set -euo pipefail
host=${1:?Pass the path to a test host built with TABCURB_UPDATE_REPO}
mkdir -p "$HOME/.cache/tabcurb"
work=$(mktemp -d "$HOME/.cache/tabcurb/mac-test.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
export HOME="$work/home"
dir="$HOME/Library/Application Support/TabCurb"
bundle="$dir/TabCurb.app"
exe="$bundle/Contents/MacOS/tabcurb-host"
cli="$bundle/Contents/Helpers/TabCurb Updater.app/Contents/MacOS/sparkle"
mkdir -p "$(dirname "$exe")" "$(dirname "$cli")" "$HOME/.local/bin"
cp "$host" "$exe"
cp "$host" "$HOME/.local/bin/tabcurb-host"

cat > "$cli" <<'DRIVER'
#!/bin/bash
printf '%s\n' "$@" >> "$HOME/arguments"
touch "$HOME/finished"
exit 4
DRIVER
chmod 755 "$cli"

message() {
  local request=$1
  printf '%s' "$request" | perl -0777 -ne 'print pack("V", length), $_' |
    "$exe" | tail -c +5
}

for command in ping sync_get_status; do
  message "{\"cmd\":\"$command\"}" | jq -e '.ok and (.capabilities | index("sparkle") != null)' >/dev/null
done
version=$("$exe" --version | cut -d ' ' -f2)
target=42.7.11
request="{\"cmd\":\"ping\",\"extensionVersion\":\"$target\"}"
for old in 0.0.1 "$version"; do
  message "{\"cmd\":\"ping\",\"extensionVersion\":\"$old\"}" | jq -e '.ok' >/dev/null
  "$exe" --self-update "$old"
done
message '{"cmd":"ping","extensionVersion":"v42.7.11"}' | jq -e '.ok == false and (.error | contains("extensionVersion"))' >/dev/null
message '{"cmd":"unknown","extensionVersion":"42.7.11"}' | jq -e '.ok == false' >/dev/null
TABCURB_NO_AUTO_UPDATE=1 message "$request" | jq -e '.ok' >/dev/null
TABCURB_NO_AUTO_UPDATE=1 "$exe" --self-update "$target"
"$HOME/.local/bin/tabcurb-host" --self-update "$target"
for invalid in "" "42.7.11/" "42.07.11" "--version"; do
  if "$exe" --self-update "$invalid"; then exit 1; fi
done
if "$exe" --self-update; then exit 1; fi
test ! -e "$HOME/arguments"
test ! -e "$dir/update.lock"
test ! -e "$dir/update-state.json"
message "$request" | jq -e '.ok' >/dev/null
for ((i=0; i<100; ++i)); do
  if test -e "$HOME/finished"; then break; fi
  sleep 0.05
done
test -e "$HOME/finished"
message "$request" | jq -e '.ok' >/dev/null
"$exe" --self-update "$target"
printf '%s\n' "$bundle" --feed-url "https://github.com/example/tabcurb/releases/download/v$target/appcast.xml" \
  --channels "v$target" --check-immediately --defer-install --user-agent-name TabCurb | diff - "$HOME/arguments"
test -s "$dir/update-state.json"
mkdir -p "$dir/backups"
echo keep > "$dir/backups/session.json"
message '{"cmd":"uninstall_host","extensionVersion":"42.7.11"}' | jq -e '.ok' >/dev/null
test -f "$dir/backups/session.json"
test ! -e "$HOME/.local/bin/tabcurb-host"
echo "macOS update routing passed"
