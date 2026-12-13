#!/usr/bin/env bash
set -euo pipefail

REPO="${TABCURB_REPO:-marcusgrando/tabcurb}"
VERSION="${TABCURB_VERSION:-latest}"
FROM_SOURCE=0
RUN_TEST=0
UNINSTALL=0
NON_INTERACTIVE=0
EXT_ID=""

while [ $# -gt 0 ]; do
  case "$1" in
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --test)
      RUN_TEST=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -y|--yes|--non-interactive)
      NON_INTERACTIVE=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--from-source] [--test] <chrome-extension-id>"
      echo "       $0 --uninstall [--yes]"
      echo "Downloads and verifies the prebuilt tabcurb-host binary from GitHub Releases (or builds locally with --from-source)."
      echo "Use --uninstall to remove the Local Companion binary, local settings, and browser registrations."
      exit 0
      ;;
    *)
      EXT_ID="$1"
      shift
      ;;
  esac
done

INTERACTIVE=0
if [ "$NON_INTERACTIVE" -eq 0 ] && [ -t 1 ] && [ -r /dev/tty ]; then
  INTERACTIVE=1
fi

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin)
    PLATFORM="darwin"
    HOST_DIRS=(
      "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
      "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
      "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    )
    ;;
  Linux)
    PLATFORM="linux"
    HOST_DIRS=(
      "$HOME/.config/google-chrome/NativeMessagingHosts"
      "$HOME/.config/chromium/NativeMessagingHosts"
      "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    )
    ;;
  *)
    echo "Error: unsupported OS '$OS'. On Windows, use native-host/install.ps1." >&2
    exit 1
    ;;
esac

detect_browser() {
  DETECTED_BROWSER_NAME=""
  DETECTED_BROWSER_TARGET=""
  if [ "$PLATFORM" = "darwin" ]; then
    local app
    for app in "Google Chrome" "Brave Browser" "Chromium"; do
      if [ -d "/Applications/${app}.app" ] || [ -d "$HOME/Applications/${app}.app" ]; then
        DETECTED_BROWSER_NAME="$app"
        DETECTED_BROWSER_TARGET="$app"
        return 0
      fi
    done
  else
    local bin
    for bin in google-chrome google-chrome-stable brave-browser chromium chromium-browser; do
      if command -v "$bin" >/dev/null 2>&1; then
        DETECTED_BROWSER_NAME="$bin"
        DETECTED_BROWSER_TARGET="$bin"
        return 0
      fi
    done
  fi
  return 1
}

open_browser_extensions() {
  if [ -z "$DETECTED_BROWSER_TARGET" ]; then
    return 1
  fi
  if [ "$PLATFORM" = "darwin" ]; then
    open -a "$DETECTED_BROWSER_TARGET" "chrome://extensions" >/dev/null 2>&1 || return 1
  else
    "$DETECTED_BROWSER_TARGET" "chrome://extensions" >/dev/null 2>&1 &
  fi
  return 0
}

remove_extension_files() {
  local dir="$1"
  if [ -L "$dir" ]; then
    echo "Refusing to change a symlinked extension directory: $dir" >&2
    return 1
  fi
  rm -f "$dir"/{manifest.json,background.js,form-observer.js,ui.css,ui.svg}
  rm -f "$dir"/{options,popup}.{html,js,css}
  if [ ! -L "$dir/icons" ]; then
    rm -f "$dir/icons"/icon{16,48,128}.png
  fi
  rmdir "$dir/icons" "$dir" 2>/dev/null || true
}

if [ "$UNINSTALL" -eq 1 ]; then
  for DIR in "${HOST_DIRS[@]}"; do
    rm -f "$DIR/com.tabcurb.host.json" "$DIR/com.tabcurb.host.json.lock"
  done
  APP_DIR="$HOME/Library/Application Support/TabCurb"
  if [ "$PLATFORM" = "linux" ]; then
    APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/tabcurb"
  fi
  CONFIG_DIR="$APP_DIR"
  if [ "$PLATFORM" = "linux" ]; then
    CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/tabcurb"
  fi
  rm -f "$HOME/.local/bin/tabcurb-host"
  if [ ! -L "$CONFIG_DIR" ]; then
    rm -f "$CONFIG_DIR"/{host.json,host.lock,update-state.json,update.lock}
  fi
  if [ ! -L "$APP_DIR" ]; then
    if [ "$PLATFORM" = darwin ] && [ -d "$APP_DIR/TabCurb.app" ]; then
      if [ -L "$APP_DIR/TabCurb.app" ] || ! codesign --verify --strict --deep \
          -R='anchor apple generic and identifier "com.tabcurb.host" and certificate leaf[subject.OU] = "MY427949GW"' "$APP_DIR/TabCurb.app"; then
        echo "Cannot verify TabCurb.app. Left the app folder untouched." >&2
        exit 1
      fi
      rm -rf "$APP_DIR/TabCurb.app"
    fi
    rm -f "$APP_DIR/tabcurb-host"
    remove_extension_files "$APP_DIR/extension"
  fi
  # Nonempty directories may contain user backups.
  rmdir "$CONFIG_DIR" "$APP_DIR" 2>/dev/null || true
  echo "TabCurb Local Companion removed."
  echo "Removed companion binary, local settings, and browser registrations."
  echo "Your cloud backup folder (if Folder Sync was enabled) was left untouched."
  if [ "$INTERACTIVE" -eq 1 ] && detect_browser && open_browser_extensions; then
    echo "Opened $DETECTED_BROWSER_NAME at chrome://extensions. Click Remove on TabCurb to finish removing the extension."
  else
    echo "Open chrome://extensions in Chrome and click Remove on TabCurb to finish removing the extension."
  fi
  exit 0
fi

if [ -z "$EXT_ID" ]; then
  echo "Usage: $0 [--from-source] [--test] <chrome-extension-id>" >&2
  echo "       $0 --uninstall [--yes]" >&2
  echo "Copy the full 32-character Extension ID from chrome://extensions or the TabCurb Settings page." >&2
  exit 1
fi

if [[ ! "$EXT_ID" =~ ^[a-p]{32}$ ]]; then
  echo "Error: invalid Chrome extension ID '$EXT_ID' (got ${#EXT_ID} chars; expected 32 lowercase letters a-p)." >&2
  echo "Copy the full ID from chrome://extensions or the TabCurb Settings page." >&2
  exit 1
fi

BIN_DIR="$HOME/.local/bin"
BIN_PATH="$BIN_DIR/tabcurb-host"
mkdir -p "$BIN_DIR"

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

case "$ARCH" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  x86_64|amd64)  ARCH_NAME="x86_64" ;;
  *)
    echo "Error: unsupported architecture '$ARCH'." >&2
    exit 1
    ;;
esac

release_url() {
  local asset="$1"
  if [ "$VERSION" = "latest" ]; then
    echo "https://github.com/${REPO}/releases/latest/download/${asset}"
  else
    echo "https://github.com/${REPO}/releases/download/${VERSION}/${asset}"
  fi
}

sha256_file() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    echo "Error: neither shasum nor sha256sum found." >&2
    exit 1
  fi
}

verify_checksum() {
  local sums_file="$1"
  local asset="$2"
  local file="$3"
  local expected
  expected="$(awk -v name="$asset" '$2 == name || $2 == "*" name {print $1; exit}' "$sums_file")"
  if [ -z "$expected" ]; then
    echo "Error: checksum for ${asset} not found in SHA256SUMS.txt." >&2
    return 1
  fi
  local actual
  actual="$(sha256_file "$file")"
  if [ "$actual" != "$expected" ]; then
    echo "Error: SHA-256 mismatch for ${asset} (expected ${expected}, got ${actual})." >&2
    return 1
  fi
}

build_from_source() {
  if [ -z "$SCRIPT_DIR" ] || [ ! -f "$SCRIPT_DIR/Cargo.toml" ]; then
    echo "Error: local Cargo.toml not found for --from-source build." >&2
    exit 1
  fi
  if ! command -v cargo >/dev/null 2>&1; then
    echo "Error: cargo not found. Install Rust from https://rustup.rs or omit --from-source to download a prebuilt binary." >&2
    exit 1
  fi
  local target_dir="${CARGO_TARGET_DIR:-$HOME/.cache/tabcurb/target}"
  mkdir -p "$target_dir"
  echo "Building tabcurb-host (release)..."
  env -u TABCURB_UPDATE_REPO CARGO_TARGET_DIR="$target_dir" cargo build --release --manifest-path "$SCRIPT_DIR/Cargo.toml"
  install -m 755 "$target_dir/release/tabcurb-host" "$BIN_PATH"
}

TMP_DIR=""
cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

install_mac_app() {
  local asset=TabCurb-macos.zip candidate="$TMP_DIR/TabCurb.app" app="$APP_DIR/TabCurb.app"
  # --check-notarization alone can succeed without a ticket. Require it before running either copy.
  local requirement='anchor apple generic and identifier "com.tabcurb.host" and certificate leaf[subject.OU] = "MY427949GW" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and notarized'
  curl -fsSL "$(release_url "$asset")" -o "$TMP_DIR/$asset"
  verify_checksum "$TMP_DIR/SHA256SUMS.txt" "$asset" "$TMP_DIR/$asset"
  ditto -x -k "$TMP_DIR/$asset" "$TMP_DIR"
  if [ -L "$candidate" ] || ! codesign --verify --deep --strict --check-notarization -R="$requirement" "$candidate"; then
    echo "TabCurb.app failed Developer ID or notarization verification." >&2
    exit 1
  fi
  local version
  version=$(plutil -extract CFBundleVersion raw "$candidate/Contents/Info.plist")
  if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
     [[ "$VERSION" != latest && "$VERSION" != "v$version" ]] ||
     [[ "$("$candidate/Contents/MacOS/tabcurb-host" --version)" != "tabcurb-host $version" ]]; then
    echo "Unexpected TabCurb.app version." >&2
    exit 1
  fi
  BIN_PATH="$app/Contents/MacOS/tabcurb-host"
  if [ -L "$app" ]; then
    echo "Refusing to replace a linked TabCurb.app." >&2
    exit 1
  fi
  if [ -e "$app" ]; then
    codesign --verify --deep --strict -R="$requirement" "$app"
    # Reconnecting a second browser must not downgrade a newer Sparkle installation.
    local installed
    installed=$(plutil -extract CFBundleVersion raw "$app/Contents/Info.plist")
    if [[ "$(printf '%s\n' "$installed" "$version" | sort -t . -k1,1n -k2,2n -k3,3n | tail -1)" = "$installed" ]]; then
      return
    fi
    mv "$app" "$TMP_DIR/previous.app"
  fi
  if ! mv "$candidate" "$app"; then
    if [ -d "$TMP_DIR/previous.app" ]; then
      mv "$TMP_DIR/previous.app" "$app" || { echo "Recover the previous app from $TMP_DIR" >&2; TMP_DIR=""; }
    fi
    exit 1
  fi
}

download_prebuilt() {
  local asset="tabcurb-host-${PLATFORM}-${ARCH_NAME}"
  if [ "$PLATFORM" = darwin ]; then
    APP_DIR="$HOME/Library/Application Support/TabCurb"
    if [ -L "$APP_DIR" ]; then
      echo "Refusing to install into a linked TabCurb directory." >&2
      exit 1
    fi
    mkdir -p "$APP_DIR"
    TMP_DIR="$(mktemp -d "$APP_DIR/.install.XXXXXXXX")"
  else
    TMP_DIR="$(mktemp -d)"
  fi

  echo "Downloading release checksums..."
  curl -fsSL "$(release_url SHA256SUMS.txt)" -o "$TMP_DIR/SHA256SUMS.txt"

  if [ "$PLATFORM" = darwin ] && [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 12 ] &&
     { [ "$VERSION" != latest ] || grep -q ' TabCurb-macos\.zip$' "$TMP_DIR/SHA256SUMS.txt"; }; then
    install_mac_app
    return
  fi

  echo "Downloading ${asset} from GitHub Releases..."
  curl -fsSL "$(release_url "$asset")" -o "$TMP_DIR/tabcurb-host"

  verify_checksum "$TMP_DIR/SHA256SUMS.txt" "$asset" "$TMP_DIR/tabcurb-host"
  install -m 755 "$TMP_DIR/tabcurb-host" "$BIN_PATH"
}

if [ "$FROM_SOURCE" -eq 1 ]; then
  build_from_source
else
  download_prebuilt
fi

write_native_manifest() {
  local manifest_file="$1"
  local raw_bin="$2"
  local escaped_bin="$3"
  local new_id="$4"

  # v0.12.0+ prints "tabcurb-host X.Y.Z" and merges allowed_origins natively via --write-manifest.
  local version_out=""
  version_out="$("$raw_bin" --version < /dev/null 2>/dev/null || true)"
  if [[ "$version_out" =~ ^tabcurb-host[[:space:]][0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    "$raw_bin" --write-manifest "$manifest_file" "$raw_bin" "$new_id" < /dev/null
    return $?
  fi

  cat > "$manifest_file" <<EOF
{
  "name": "com.tabcurb.host",
  "description": "TabCurb exact Chrome memory reporter",
  "path": "$escaped_bin",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$new_id/"
  ]
}
EOF
}

ESCAPED_BIN_PATH="$(json_escape "$BIN_PATH")"
REGISTERED=0
for DIR in "${HOST_DIRS[@]}"; do
  PARENT_DIR="$(dirname "$DIR")"
  if [ -d "$PARENT_DIR" ]; then
    mkdir -p "$DIR"
    write_native_manifest "$DIR/com.tabcurb.host.json" "$BIN_PATH" "$ESCAPED_BIN_PATH" "$EXT_ID"
    echo "Registered native host manifest at $DIR/com.tabcurb.host.json"
    REGISTERED=1
  fi
done

if [ "$REGISTERED" -eq 0 ]; then
  DIR="${HOST_DIRS[0]}"
  mkdir -p "$DIR"
  write_native_manifest "$DIR/com.tabcurb.host.json" "$BIN_PATH" "$ESCAPED_BIN_PATH" "$EXT_ID"
  echo "Registered native host manifest at $DIR/com.tabcurb.host.json"
fi

if [ "$PLATFORM" = darwin ] && [ "$BIN_PATH" != "$BIN_DIR/tabcurb-host" ]; then
  # Retire the two legacy paths only after every browser registration succeeds.
  rm -f "$BIN_DIR/tabcurb-host" "$APP_DIR/tabcurb-host"
fi

if [ "$RUN_TEST" -eq 1 ]; then
  echo "Self-test (--once):"
  "$BIN_PATH" --once
fi

echo ""
echo "Local Companion installed. Return to TabCurb Settings in Chrome and click Connect."
