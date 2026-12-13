# Privacy Policy — TabCurb

**Last updated:** 2026-12-10

TabCurb runs entirely on your device. It does not collect, transmit, sell, or share any personal data, browsing history, or telemetry with any server.

## Data Stored Locally

By default, all data used by TabCurb stays inside your browser profile:

- **Extension settings** (`chrome.storage.local`): your memory budget, eviction thresholds, snapshot interval, and protected domain allowlist.
- **Tab activity timestamps** (`chrome.storage.local`): last-active timestamps and URLs used to rank tabs by recent activity across browser restarts.
- **Local session snapshot cache** (`chrome.storage.local`, key `tabCurb.sessionSnapshots`): active only when Folder Sync is configured. Stores up to 5 recent auto snapshots (plus pending manual snapshots, capped at 1 MB total) of open `http(s)` tabs (URL, title, order, pinned/kept state, window state, and tab group metadata) captured on your configured interval (`1` to `1440` minutes, default `5`), before restores, on window close, and on manual save. Snapshots never sync via Chrome Sync and can be cleared at any time in Settings.
- **Window recovery cache** (`chrome.storage.session`): active only when Folder Sync and automatic snapshots are enabled. Keeps open tabs' URLs, titles, and window metadata in session storage to capture a closing window after the extension worker restarts.
- **Transient weight cache** (`chrome.storage.session`): short-lived numeric metrics (JS heap size, DOM node count, media element count) and the last observed edit flag cleared when Chrome closes.
- **Transient active upload state** (`chrome.storage.session`, key `tabCurb.activeUploads`): used only when optional Active upload detection is enabled. Stores only Chrome tab IDs, request IDs, and timestamps for in-flight uploads and short post-chunk cooldowns in regular tabs. Incognito uploads leave no entry. Never stores URLs, headers, filenames, or request bodies, and clears automatically when disabled, revoked, or when Chrome closes.
- **Update check cache** (`chrome.storage.local`, key `tabCurb.updateState`): used only for unpacked developer installs (`installType === "development"`). Stores the timestamp, ETag, latest release tag/URL, and any dismissed version from the optional daily GitHub Releases check. Chrome Web Store and enterprise-managed installs receive updates externally and do not run this check.

## Optional Folder Sync (Off by Default)

Session snapshots are gated on Folder Sync. If you install the optional Local Companion (`com.tabcurb.host`) **and** explicitly select a sync folder for this Chrome profile in Settings, TabCurb writes JSON files inside that user-chosen directory under `devices/<deviceId>/`:

- **Device metadata** (`meta.json`): device ID, device name (defaults to and follows the computer's hostname automatically, or uses your optional Settings override), and last seen timestamp.
- **Session snapshots** (`snapshots/*.json`, `index.json`, and `index-parts/*.json` for larger collections): retained with up to 20 recent, 24 hourly, 30 daily, and unlimited manual snapshots. Rotation keeps the newest whole-session backup. Automatic capture interval is configurable from `1` to `1440` minutes (default `5`).
- **Remote deletions** leave a file named `snapshots/deleted-<id>.json` in the original device’s folder. It contains only the snapshot ID. It stays there so a cached copy cannot bring the snapshot back. Anyone with write access to your sync folder can create a deletion record.
- **Extension settings** include your configuration and domain allowlist in `config-v2.json`.

Chrome or your administrator handles extension updates for Chrome Web Store and enterprise installs. Unpacked developer installs can check `https://api.github.com/repos/marcusgrando/tabcurb/releases/latest` once a day. Settings lets you turn this off.

The extension sends its version to the optional Companion on your computer. Starting with Companion 0.13.4, a newer extension can trigger a download of its matching release from GitHub at most once every five minutes. On macOS, Sparkle reads the signed feed for that release. Linux and Windows download its checksums and binary. Older Companions may still check GitHub Latest or the shared Sparkle feed.

GitHub receives your network address, the HTTP user agent and the requested release version. Update requests include no tabs, browsing history, backups or profile identifiers. Source builds never check for updates. Set `TABCURB_NO_AUTO_UPDATE=1` in the Companion environment to disable checks.

If you choose a folder managed by a cloud client, that provider replicates files under your account settings and its privacy policy. Each Chrome profile opts in independently through its own `deviceId`.

## Permissions

### Core Permissions

- `tabs`: list open tabs, discard inactive tabs to free RAM, and restore saved snapshots.
- `storage`: persist settings, activity timestamps, and the local session snapshot cache when Folder Sync is configured.
- `alarms`: run periodic memory, snapshot, and idle-tab checks in the background.
- `system.memory`: read total and available system RAM to react to system memory pressure without external software.
- `tabGroups`: preserve and restore tab group metadata for session snapshots.
- `webNavigation`: map each tab's frames to Chromium renderer process IDs (`frame.processId`) so the optional Local Companion can attribute OS renderer memory to open tabs without injecting scripts into pages.

### Optional Permissions (Off by Default)

- `nativeMessaging`: connects only to the local `com.tabcurb.host` binary if you choose to install it, to read exact numeric Chrome process memory totals and, only if you explicitly select a sync folder for this profile, read and write TabCurb backup files strictly inside that folder.
- `scripting` and `http://*/*` / `https://*/*` let Weighted Eviction measure heap size and count DOM and media elements. When form protection is also enabled, an isolated script in each accessible frame compares edits with the field's value before editing. It keeps a fingerprint or selection state in that document's memory and reports only whether an edit is pending. Password inputs are excluded. Field contents and fingerprints never leave the document. Disabling protection or revoking page access stops observation.
- `webRequest` and `http://*/*` / `https://*/*` (off by default) let optional Active upload detection observe HTTP `POST`, `PUT`, and `PATCH` metadata (`Content-Type`, `Content-Range`, `Upload-Offset`, `Content-Length`, and whether Chrome reports a file reference or body size >= 64 KiB) to pause sleeping during active transfers. Request contents, URLs, filenames, and headers are never logged, persisted, or transmitted. Disabling upload protection or revoking permission removes all listeners and clears transient state.

## Incognito Mode

TabCurb uses `"incognito": "spanning"`, which Chrome keeps disabled by default. If you explicitly turn on **Allow in Incognito** in `chrome://extensions` and have the Local Companion installed, TabCurb reads only numeric Incognito tab counts and renderer process IDs to show aggregate Incognito memory in the breakdown. Incognito URLs, titles, and tab entries are never listed in the palette, never auto-slept, never inspected by page scripts, and never written to browser storage or Folder Sync.

## Third Parties

TabCurb includes no analytics or crash reporters. The macOS Companion includes the open-source Sparkle framework for updates. System profiling is off. GitHub hosts the update files. Apple verifies the Developer ID signature and notarization through macOS security services.

## Contact

Questions or issues can be filed at https://github.com/marcusgrando/tabcurb/issues.
