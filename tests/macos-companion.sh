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
exit 4
DRIVER
chmod 755 "$cli"

message() {
  local request=$1
  printf '%s' "$request" | perl -0777 -ne 'print pack("V", length), $_' |
    TABCURB_NO_AUTO_UPDATE=1 "$exe" | tail -c +5
}

for command in ping sync_get_status; do
  message "{\"cmd\":\"$command\"}" | jq -e '.ok and (.capabilities | index("sparkle") != null)' >/dev/null
done
TABCURB_NO_AUTO_UPDATE=1 "$exe" --self-update
test ! -e "$HOME/arguments"
test ! -e "$dir/update-state.json"
"$HOME/.local/bin/tabcurb-host" --self-update
test ! -e "$dir/update-state.json"
"$exe" --self-update
"$exe" --self-update
printf '%s\n' "$bundle" --defer-install --user-agent-name TabCurb | diff - "$HOME/arguments"
test -s "$dir/update-state.json"
mkdir -p "$dir/backups"
echo keep > "$dir/backups/session.json"
message '{"cmd":"uninstall_host"}' | jq -e '.ok' >/dev/null
test -f "$dir/backups/session.json"
test ! -e "$HOME/.local/bin/tabcurb-host"
echo "macOS update routing passed"
