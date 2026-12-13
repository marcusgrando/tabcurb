# Chrome Web Store Publishing Guide

TabCurb publishes as a standalone extension on the Chrome Web Store. GitHub Releases distributes the optional Local Companion. The Companion follows the version running in the browser.

When installed from the Chrome Web Store or via enterprise policy, `chrome.management.getSelf().installType` is not `"development"` (and Chrome injects `update_url` for store installs). TabCurb detects this automatically with no extra permission, lets Chrome or the administrator manage extension updates, and makes zero outbound network requests from the extension.

## 1. One-Time Initial Upload (Manual)

The Chrome Web Store API only updates existing items. You must create the item once in the Developer Dashboard.

Because TabCurb Settings pins the optional Local Companion install command to the extension's `manifest.json` version (`vX.Y.Z`), publish the matching GitHub Release first so those installer URLs and companion binaries are live before submitting to the store:

1. Tag and push the release matching `manifest.json` (for example `v0.12.0`):
   ```bash
   git tag v0.12.0
   git push origin v0.12.0
   ```
   Wait for `.github/workflows/release.yml` to publish the GitHub Release with `tabcurb-extension.zip`, `SHA256SUMS.txt`, and all platform `tabcurb-host` binaries.
2. Download `tabcurb-extension.zip` from that published GitHub Release (or run `bun run package` from the exact tagged commit).
3. Open the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) and click **New Item**.
4. Upload `tabcurb-extension.zip`.
5. Copy the generated 32-character **Item ID** (fixed Extension ID) from the **Package** tab or the dashboard URL. You can already share this ID with IT for corporate Chrome `ExtensionInstallAllowlist` policies.
6. Fill in the **Store listing** and **Privacy** tabs using the fields below, then click **Submit for review**.

## 2. Store Listing Copy

- **Title:** `TabCurb`
- **Summary** (98 / 132 chars):
  > Strict Chrome memory budget, banded tab discarding, fast startup, and conflict-free session backup.
- **Category:** `Productivity` (or `Workflow & Planning`)
- **Language:** `English`
- **Official URL:** Leave blank (requires Google Search Console ownership verification, which is not possible on `github.com`)
- **Homepage URL:** `https://github.com/marcusgrando/tabcurb`
- **Support URL:** `https://github.com/marcusgrando/tabcurb/issues`
- **Assets to upload:**
  - Store icon (`128x128` PNG): `assets/icons/icon128.png`
  - Screenshot 1 (`1280x800` RGB PNG): `assets/cws/screenshot-1-palette.png`
  - Screenshot 2 (`1280x800` RGB PNG): `assets/cws/screenshot-2-settings.png`
  - Small promo tile (`440x280` RGB PNG): `assets/cws/promo-small-440x280.png`

### Detailed Description

```text
TabCurb keeps Chrome fast and bounded in RAM without closing your tabs.

What works out of the box:
- Fast Chrome startup: discards unprotected background tabs immediately on startup so restored sessions stay light.
- Automatic memory-pressure sleeping: puts idle or heavy background tabs to sleep when system memory drops below OS-calibrated thresholds.
- Open the palette with Alt+Shift+K or keep it in the side panel. Search tabs, protect a site, or put other tabs in this window to sleep.
- Save your session in this browser and restore it from Settings without installing extra software.
- Tab protections: never sleeps active, audible, pinned, kept, or allowlisted tabs. Optional page access also protects tabs with unsaved form edits, active screen sharing, or Picture-in-Picture, and an opt-in setting pauses sleeping during active HTTP uploads.

Optional Local Companion (installed separately):
Chrome extensions cannot read exact browser process memory or keep background write access to local folders across restarts. If you want exact Chrome RAM budgets (for example RAM / 2), per-tab OS memory breakdown, or conflict-free session backups to a local or cloud-synced folder (iCloud Drive, Google Drive, OneDrive, Dropbox, Syncthing), you can install the open-source Local Companion from Settings -> System.

Privacy:
- Runs entirely locally on your computer.
- No accounts, no analytics, no telemetry, and no remote servers.
- Source code and privacy policy are public on GitHub.
```

## 3. Privacy Practices Tab

- **Privacy Policy URL:** `https://github.com/marcusgrando/tabcurb/blob/main/PRIVACY.md`
- **Remote code:** `No, I am not using remote code`
- **Data usage certification:** Check all three boxes confirming TabCurb does not collect, sell, or transfer user data to third parties.

### Single Purpose Description

```text
Keep Chrome memory usage bounded by automatically discarding inactive or heavy background tabs, providing a keyboard-first open-tabs palette, and optionally backing up tab sessions to a user-chosen local folder.
```

### Permission Justifications

Paste the matching justification for each permission listed in the dashboard:

- **`tabs`:**
  > Required to list open and sleeping tabs in the palette, discard inactive background tabs to free RAM, track tab recency, and restore saved session snapshots.
- **`storage`:**
  > Required to store user settings, tab activity timestamps across restarts, and saved sessions locally in the browser profile.
- **`sidePanel`**
  > Keeps the tab palette open while you switch tabs.
- **`alarms`:**
  > Required to schedule periodic background memory checks every 30 seconds and automatic session snapshot intervals when Folder Sync is enabled.
- **`system.memory`:**
  > Required to read total and available system RAM so TabCurb can discard background tabs under memory pressure without external software.
- **`tabGroups`:**
  > Required to preserve and restore tab group names, colors, and collapsed state when capturing and restoring session snapshots.
- **`webNavigation`:**
  > Required to map loaded tab frames to Chromium renderer process IDs (`frame.processId`) so the optional Local Companion can attribute OS renderer memory to open tabs without injecting scripts into pages.
- **`nativeMessaging` (optional):**
  > Optional permission, off by default. Connects only to the user-installed open-source Local Companion (`com.tabcurb.host`) to read exact Chrome process RAM totals and write session snapshots strictly inside a folder explicitly chosen by the user.
- **`scripting` (optional):**
  > Optional permission, off by default. Runs an isolated observer to detect unsaved form edits, Picture-in-Picture, and screen sharing before discarding a tab, and samples fallback page weight (JS heap, DOM nodes, media elements) when the Local Companion is not installed.
- **`webRequest` (optional):**
  > Optional permission, off by default. Inspects request headers and transfer metadata for POST, PUT, and PATCH requests to pause discarding tabs with active uploads. Request bodies, URLs, and filenames are never stored or transmitted.
- **Host permissions (`http://*/*`, `https://*/*`, optional):**
  > Optional host access requested only when the user enables page protections (unsaved forms, PiP, screen sharing, fallback tab weight) or opt-in active upload protection across websites they browse.

## 4. Automated Publishing via GitHub Actions

`.github/workflows/release.yml` includes a `publish-chrome-web-store` job backed by `scripts/publish-cws.ts` using Chrome Web Store API v2 (`chromewebstore.googleapis.com`).

- On every pushed tag (`v*`), the workflow builds and tests the extension, publishes the GitHub Release with companion binaries, and then uploads and submits `dist/tabcurb-extension.zip` to the Chrome Web Store.
- If none of the CWS secrets are set yet, tag releases still succeed and log a notice skipping CWS upload. If secrets are partially configured, the job fails loudly.
- You can also run a manual upload from **Actions -> Release -> Run workflow** with `publish_cws: true`. Non-draft manual submissions verify that the matching `vX.Y.Z` GitHub Release, companion binaries, and installers are already published. Set `cws_skip_publish: true` to upload a draft without submitting for review.

### One-Time OAuth Setup

1. Open [Google Cloud Console](https://console.cloud.google.com/), create or select a project, and enable the **Chrome Web Store API**.
2. Under **APIs & Services -> OAuth consent screen**, configure an app (External is fine in Testing mode if you add your Chrome Web Store developer email as a Test user, or Internal for Google Workspace).
3. Under **APIs & Services -> Credentials**, create an **OAuth client ID** of type **Web application** with Authorized redirect URI `https://developers.google.com/oauthplayground`. Save the **Client ID** and **Client Secret**.
4. Open [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/):
   - Click the gear icon (top right), check **Use your own OAuth credentials**, and enter your Client ID and Client Secret.
   - In Step 1, enter scope `https://www.googleapis.com/auth/chromewebstore` and click **Authorize APIs** using the Google account that owns the Chrome Web Store item.
   - In Step 2, click **Exchange authorization code for tokens** and copy the **Refresh token**.
   - Note: OAuth apps left in **Testing** mode expire refresh tokens after 7 days. Publish the OAuth consent screen (no verification is needed if you use an Internal Workspace app, or if you only use a service account linked in the Developer Dashboard) so the refresh token does not expire weekly.
5. In the Chrome Web Store Developer Dashboard:
   - Copy your **Publisher ID** from **Account** (or **Publisher -> Settings**).
   - Copy your 32-character **Extension ID** from the item's **Package** tab.
6. In GitHub (**Repository -> Settings -> Secrets and variables -> Actions**), add these 5 repository secrets:
   - `CWS_PUBLISHER_ID`
   - `CWS_EXTENSION_ID`
   - `CWS_CLIENT_ID`
   - `CWS_CLIENT_SECRET`
   - `CWS_REFRESH_TOKEN`

### Local Dry Run

To validate a packaged ZIP and local environment variables without calling Google APIs:

```bash
bun run package
bun run publish:cws -- --dry-run
```

## 5. Companion Binary Self-Update and Backward Compatibility

Publish the GitHub assets before submitting the extension. Companion 0.13.4 and later use the running extension’s `extensionVersion` to select the exact tag. Only a newer version triggers a check, at most once every five minutes. On Linux and Windows the worker verifies the checksum and version before replacing the executable. It waits 24 hours before retrying a failed version.

On macOS 12 and later, Quick setup verifies the checksum, Developer ID and notarization of `TabCurb-macos.zip` and its app before switching the browser manifests. New standalone Mac binaries keep the messaging protocol and skip automatic updates.

The release job builds the universal app and embeds the [Sparkle CLI](https://sparkle-project.org/documentation/sparkle-cli/). It signs nested code before the app, submits the app and both standalone binaries to Apple, staples the ticket, then signs the final ZIP and feed. The job requires `APPLE_CERT_P12_BASE64`, `APPLE_CERT_PASSWORD`, `APPLE_NOTARY_KEY_P8_BASE64`, `APPLE_NOTARY_KEY_ID`, and `SPARKLE_PRIVATE_KEY`. Team keys also require `APPLE_NOTARY_ISSUER_ID`.

Use the base64 seed exported by Sparkle’s `generate_keys` for `SPARKLE_PRIVATE_KEY`. The public key must match `scripts/macos/sparkle.pub`. Preserve the signing key across releases. [Sparkle’s key rotation rules](https://sparkle-project.org/documentation/#rotating-signing-keys) apply to installed apps.

Publish the signed `appcast.xml` and ZIP together on each versioned release. The Sparkle channel must match the tag. The release workflow advances [GitHub Latest](https://github.com/marcusgrando/tabcurb/releases/latest) only when the new stable version is higher. To roll back a change, ship the revert in a higher patch release.

Keep the shared [Sparkle feed](https://github.com/marcusgrando/tabcurb/releases/tag/sparkle) pinned to 0.13.4. TabCurb.app 0.13.3 reads only the default channel and ignores the versioned release feed. If the shared asset needs restoring, use the exact signed bytes in [appcast.xml](../scripts/macos/migration/appcast.xml). Editing the XML invalidates its signature. On macOS, run `bash tests/macos-migration.sh` to check the live feed with both clients without installing either update.

Profiles on the same OS account share one Companion and can update at different times. Keep `native-host/` compatible in both directions.

- Never remove or rename existing `cmd` names, request fields, response fields, or `capabilities` strings.
- Mark every new request field optional (`#[serde(default)]`) and keep new response fields purely additive.
- Keep `--version` (`tabcurb-host <major>.<minor>.<patch>`), `--once`, and the GitHub Release asset naming scheme (`tabcurb-host-<os>-<arch>[.exe]`, `SHA256SUMS.txt`) stable.
- Keep `RECOMMENDED_HOST_VERSION` at the first version that supports extension-led updates. Raising it prompts users to run Quick setup again.
