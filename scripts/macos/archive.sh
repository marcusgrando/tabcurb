#!/usr/bin/env bash
# Archive the final, stapled app. Both signatures must cover the exact bytes published.
set -euo pipefail
sdk=${1:?Sparkle SDK directory}
app=${2:?Signed app path}
version=${3:?Companion version}
: "${SPARKLE_PRIVATE_KEY:?Missing Sparkle signing key}"
: "${GITHUB_REPOSITORY:?Missing release repository}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$(plutil -extract CFBundleVersion raw "$app/Contents/Info.plist")" = "$version" ]]
dir=$(dirname "$app")
archive="$dir/TabCurb-macos.zip"
feed="$dir/appcast.xml"
ditto -c -k --keepParent "$app" "$archive"
signature=$("$sdk/bin/sign_update" --ed-key-file - -p "$archive" <<< "$SPARKLE_PRIVATE_KEY")
"$sdk/bin/sign_update" --verify --ed-key-file - "$archive" "$signature" <<< "$SPARKLE_PRIVATE_KEY"
cat > "$feed" <<XML
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>TabCurb</title>
    <item>
      <title>TabCurb $version</title>
      <sparkle:channel>v$version</sparkle:channel>
      <sparkle:version>$version</sparkle:version>
      <sparkle:minimumSystemVersion>12.0</sparkle:minimumSystemVersion>
      <enclosure url="https://github.com/$GITHUB_REPOSITORY/releases/download/v$version/TabCurb-macos.zip"
                 length="$(stat -f %z "$archive")" type="application/octet-stream" sparkle:edSignature="$signature" />
    </item>
  </channel>
</rss>
XML
"$sdk/bin/sign_update" --ed-key-file - "$feed" <<< "$SPARKLE_PRIVATE_KEY"
"$sdk/bin/sign_update" --verify --ed-key-file - "$feed" <<< "$SPARKLE_PRIVATE_KEY"
