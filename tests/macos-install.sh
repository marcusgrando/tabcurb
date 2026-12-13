#!/usr/bin/env bash
# Local release fixture. An ad hoc signature must be rejected before replacing a working host.
set -euo pipefail
release=${1:?Release fixture directory}
version=${2:?Companion version}
export HOME="$release/home" RELEASE_FIXTURE="$release" TABCURB_VERSION="v$version"
app_dir="$HOME/Library/Application Support/TabCurb"
bundle="$app_dir/TabCurb.app"
exe="$bundle/Contents/MacOS/tabcurb-host"
manifest="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.tabcurb.host.json"
legacy="$HOME/.local/bin/tabcurb-host"
mkdir -p "$release/tools" "$app_dir" "$(dirname "$manifest")" "$(dirname "$legacy")"
cp native-host/install.sh "$release/tabcurb-install-macos.sh"
echo '{}' > "$release/manifest.json"
(cd "$release" && zip -q tabcurb-extension.zip manifest.json &&
  shasum -a 256 TabCurb-macos.zip tabcurb-install-macos.sh tabcurb-extension.zip > SHA256SUMS.txt)
cat > "$release/tools/curl" <<'CURL'
#!/bin/bash
set -eu
cp "$RELEASE_FIXTURE/${2##*/}" "$4"
CURL
chmod +x "$release/tools/curl"
export PATH="$release/tools:$PATH"
id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
printf 'legacy' > "$legacy"
printf '{"allowed_origins":["chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/"]}' > "$manifest"
echo keep > "$app_dir/host.json"
if bash native-host/install.sh "$id" > "$release/install.log" 2>&1; then
  echo "Accepted an untrusted app" >&2
  exit 1
fi
grep -Eq 'requirement|signature|Developer ID' "$release/install.log" || { cat "$release/install.log"; exit 1; }
test "$(cat "$legacy")" = legacy
test ! -e "$bundle"

# Simulate the Developer ID separately so a valid signature alone cannot pass installation.
cat > "$release/tools/codesign" <<'TRUST'
#!/bin/bash
set -eu
[[ "$*" == *com.tabcurb.host* && "$*" == *MY427949GW* ]] || exit 1
if [[ "$*" == *" and notarized"* && "${TEST_NOTARIZED:-0}" == 0 ]]; then
  exec /usr/bin/codesign --verify --deep --strict -R='notarized' "${!#}"
fi
/usr/bin/codesign --verify --deep --strict "${!#}"
TRUST
chmod +x "$release/tools/codesign"
if TEST_NOTARIZED=0 bash native-host/install.sh "$id" > "$release/install.log" 2>&1; then
  echo "Accepted a signed app without notarization" >&2
  exit 1
fi
grep -q 'failed Developer ID or notarization verification' "$release/install.log"
test "$(cat "$legacy")" = legacy
test ! -e "$bundle"
jq -e '.allowed_origins == ["chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/"]' "$manifest" >/dev/null

export TEST_NOTARIZED=1
bash native-host/install.sh "$id"
test "$("$exe" --version)" = "tabcurb-host $version"
test "$(cat "$app_dir/host.json")" = keep
test ! -e "$legacy"
jq -e --arg exe "$exe" '.path == $exe and (.allowed_origins | length) == 2' "$manifest" >/dev/null
bash native-host/install.sh "$id"
test "$(jq '.allowed_origins | length' "$manifest")" = 2
for installer in install.sh native-host/install.sh; do
  bash "$installer" --yes --uninstall
  test ! -e "$bundle"
  test ! -e "$manifest"
  if [[ "$installer" = install.sh ]]; then
    for tool in pbcopy open; do
      printf '#!/bin/bash\ncat >/dev/null\n' > "$release/tools/$tool"
      chmod +x "$release/tools/$tool"
    done
    bash install.sh --yes </dev/null
    test "$(jq -r .path "$manifest")" = "$exe"
  fi
done
echo "macOS installation, migration and removal passed"
