#!/usr/bin/env bash
# Sparkle ships its CLI as source. Build it against the matching binary framework.
set -euo pipefail
sdk=${1:?SDK directory required}
mkdir -p "$sdk"
cd "$sdk"
gh release download 2.10.1 -R sparkle-project/Sparkle -p Sparkle-2.10.1.tar.xz
echo '1a856d2a9edb8e628de88121d7be04cf0e2167f8641650b78fca00b14244cf27  Sparkle-2.10.1.tar.xz' | shasum -a 256 -c -
tar -xf Sparkle-2.10.1.tar.xz
gh api repos/sparkle-project/Sparkle/tarball/ab7d71291238df6e0492143b120c9b696a35f603 |
  tar -xz --strip-components=1 --include='*/sparkle-cli/*'
source_hash=$(cat sparkle-cli/SPUCommandLineDriver.{h,m} sparkle-cli/SPUCommandLineUserDriver.{h,m} sparkle-cli/main.m | shasum -a 256)
if [[ "${source_hash%% *}" != d900db0fbe4a5c71acb76abd9dd245599a20bc6119b1b2a4119f6b69e947f74a ]]; then
  echo "Sparkle CLI source checksum mismatch" >&2
  exit 1
fi
clang -arch arm64 -arch x86_64 -mmacosx-version-min=12.0 -fobjc-arc \
  '-DSPU_OBJC_DIRECT=__attribute__((objc_direct))' \
  '-DSPU_OBJC_DIRECT_MEMBERS=__attribute__((objc_direct_members))' \
  -F . -framework Sparkle -framework Cocoa -Wl,-rpath,@executable_path/../Frameworks \
  sparkle-cli/main.m sparkle-cli/SPUCommandLineDriver.m sparkle-cli/SPUCommandLineUserDriver.m -o sparkle
