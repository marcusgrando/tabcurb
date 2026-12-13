<p align="center">
  <img src="assets/icons/icon128.png" width="72" height="72" alt="TabCurb logo" />
</p>

<h1 align="center">TabCurb</h1>

<p align="center">
  Keep Chrome fast and bounded in RAM. TabCurb enforces a memory-banded RAM budget (<code>RAM / 2</code> by default), discards background tabs on startup, provides a keyboard-first open-tabs palette, and backs up sessions via optional Folder Sync.
</p>

<p align="center">
  Everything runs locally on your machine. No accounts, no telemetry. See <a href="PRIVACY.md">PRIVACY.md</a>.
</p>

## Preview

<table>
  <tr>
    <td width="38%" valign="top">
      <img src="assets/screenshot-popup.png" alt="TabCurb tab palette showing Chrome RAM usage, loaded tabs, and sleeping tabs" />
    </td>
    <td width="62%" valign="top">
      <img src="assets/screenshot-settings.png" alt="TabCurb Settings showing Local Companion memory budget controls and protections" />
    </td>
  </tr>
</table>

## Install

1. Install TabCurb from the **[Chrome Web Store](https://chromewebstore.google.com/detail/tabcurb/lnbgadenkmlfnikfdgeocaedmjkagnfk)**.
2. After installing, TabCurb Settings opens with **Quick setup**. Follow the steps shown for your operating system (macOS, Windows, or Linux) if you want to add the optional Local Companion, enable page protections, or pick a cloud folder for backups.

TabCurb works immediately after installing from the Chrome Web Store: startup tab discarding, system-memory-pressure eviction, fallback Weighted Eviction, the open-tabs palette, and all tab protections work without extra software. Chrome keeps the extension updated automatically.

### Optional Local Companion

Chrome does not allow extensions to read exact browser process memory or keep background write access to local folders across restarts. Two optional features use the open-source Local Companion (`tabcurb-host`), installed in one step from **Quick setup** (or **Settings -> System -> Local Companion**):

- **Exact Chrome & Per-Tab RAM:** Reads Chrome's actual OS process memory (`phys_footprint` on macOS, PSS/RSS on Linux, Working Set and per-renderer Private Bytes on Windows) and attributes each renderer process to its open tabs.
- **Automatic Folder Sync:** Writes conflict-free session snapshots directly to your iCloud Drive, Google Drive, OneDrive, Dropbox, or Syncthing folder in the background without an external server or cloud account.

On macOS, **TabCurb.app 0.13.3** updates automatically to 0.13.4, even if Chrome still runs an older extension. You can skip the reinstall prompt in older versions of Settings.

On Windows and Linux, official Companion versions 0.12.0 through 0.13.3 update automatically from the [latest GitHub release](https://github.com/marcusgrando/tabcurb/releases/latest). This update can arrive before Chrome updates the extension.

If you use the standalone Mac executable or a Windows or Linux Companion older than 0.12.0, run the command in **Settings → System → Local Companion** once with extension 0.13.4 or later. Then test the connection. Your settings and backups stay in place.

After setup, the Companion updates in the background when a newer extension first uses it. It downloads that exact version. If you use several profiles or browsers on the same account, the first one to update can upgrade the shared Companion. Other profiles keep working.

On macOS 12 or later, Quick setup installs **TabCurb.app** for your account. Sparkle verifies signed updates and installs them after the Companion exits. Linux and Windows verify the checksum and version before installation. Set `TABCURB_NO_AUTO_UPDATE=1` in the host environment to disable updates. ChromeOS handles memory pressure without the Companion.

## Uninstall

- **From Chrome (all in one):** Open TabCurb **Settings -> System -> Uninstall TabCurb** and confirm. When the Local Companion is connected, this removes the companion binary, its local settings, browser registrations, and the Chrome extension together.
- **From Terminal / PowerShell:** Run the command for your system. It removes the Local Companion binary, local settings, and browser registrations, then opens `chrome://extensions` so you can click **Remove** on TabCurb:
  - **macOS / Linux (Terminal):**
    ```bash
    curl -fsSL https://raw.githubusercontent.com/marcusgrando/tabcurb/main/native-host/install.sh | bash -s -- --uninstall
    ```
  - **Windows (PowerShell):**
    ```powershell
    & ([scriptblock]::Create((irm https://raw.githubusercontent.com/marcusgrando/tabcurb/main/native-host/install.ps1))) -Uninstall
    ```

Any cloud backup folder you chose for Folder Sync is never deleted during uninstall.

## How Memory-Banded Eviction Works

TabCurb requests a memory check every 30 seconds and checks again when you open or switch tabs. How it decides depends on whether the optional Local Companion is installed. Settings shows only the options that apply, with the current numbers.

### With the Local Companion: a Chrome RAM budget

The companion measures Chrome's own memory. The default budget is half your system RAM.

- **Below the sleep threshold (default 80%).** Memory checks leave tabs loaded.
- **At or above the sleep threshold.** Each check puts up to two eligible tabs to sleep, starting with the least recently used. There is no minimum idle time.
- **At or above the size threshold (default 100%).** The heaviest tabs go first using real per-tab OS renderer memory from the Local Companion (prioritizing tabs whose renderer is not shared with a protected tab), or fallback page heuristics when page access is enabled without the companion. As usage drops below the size threshold, checks resume least-recently-used order until usage falls below the sleep threshold or all remaining tabs are protected. Both thresholds are configurable.
- **Chrome startup:** Non-protected background tabs are discarded immediately on startup (`startupSweep`, enabled by default).

### Without the Local Companion: system memory pressure

A Chrome extension cannot read Chrome's own memory, so TabCurb reacts to how much memory the computer has free. There is no budget to set.

| System | Least recently used first | Heaviest first |
| --- | --- | --- |
| Windows | 1000 MB free or less | 400 MB free or less |
| macOS | 800 MB free or less | 400 MB free or less |
| Linux | 10% of RAM free or less | 5% of RAM or 200 MB free or less |
| ChromeOS | Off. ChromeOS discards tabs under pressure itself. | Off |

Each check still puts at most two tabs to sleep. When other apps hold the memory, sleeping tabs may not help, so after four tabs sleep without freeing memory TabCurb waits until the pressure ends. Tabs still sleep on Chrome startup.

TabCurb protects active, audible, pinned, kept, and allowlisted tabs by default. With Weighted Eviction page access and form protection enabled, the palette shows `Form` after an observed edit. A title or filter filled in by the page leaves the tab eligible for sleep. Protection clears when the field returns to its value before the edit, whether you undo the change or the app empties the field after sending, as chat and e-mail apps do. If an app intercepts a submission, TabCurb keeps the draft protected even if the save fails. A silent save can leave the tab protected until the field is cleared, removed or reloaded.

## Manage tabs and save a session

Open the palette with **Alt+Shift+K** or the toolbar icon. Choose **Side panel** to keep it open as you switch tabs.

- **Keep** asks Chrome to leave this tab loaded, even after you switch away. Select **Kept** to release it. Closing the tab or restarting Chrome ends the hold.
- **Protect** adds the current hostname and its subdomains to **Settings → Protections → Protected sites**. Remove the entry there to undo it.
- **Sleep other tabs** puts eligible background tabs in this window to sleep even when memory is available. Both visible panes of a split view stay awake. If form protection detects a draft, only **Sleep** on that tab followed by **Sleep anyway** can override it.
- **Save session** saves web tabs from all regular windows in this browser profile. Restore them or name a new snapshot in **Settings → Session recovery**. Manual saves work without the Companion. They share 1 MB of local storage. If a new save would overwrite an unsynced manual session, TabCurb asks you to free space.

## Optional Capabilities

- **Exact Chrome & Per-Tab RAM:** Measures exact Chrome and per-tab renderer memory (PSS/RSS on Linux, `phys_footprint` on macOS, Working Set and per-renderer Private Bytes on Windows) instead of OS-wide RAM or JS heap alone. Follow step 1 of **Quick setup** (or **Settings -> System -> Local Companion**) to install it for your operating system.
- **Weighted Eviction & Page Protections:** In **Settings** -> **Memory**, toggle **Sleep heaviest tabs first (Weighted Eviction)** to discard heavier tabs first at the size threshold (default `100%`) using exact per-tab OS memory from the Local Companion, or fallback page heuristics (JS heap, DOM size, and media elements) when the companion is not installed. Optional page access under **Settings** -> **Protections** also protects unsaved form edits, active screen sharing, and Picture-in-Picture, and revokes automatically when turned off.
- **Active upload detection (off by default):** In **Settings** -> **Protections**, toggle **Protect tabs with active uploads** to pause sleeping while a tab has an active HTTP upload (`POST`/`PUT`/`PATCH` file, multipart, binary, or chunked transfer) and during brief 20-second gaps between chunks. The palette shows `Upload` while protected. Turning it off revokes `webRequest` access automatically. Off by default because Chrome's `webRequest` filter cannot restrict by HTTP method and wakes the extension on background XHR/fetch traffic. Uploads sent from Service Workers, WebSockets, or WebRTC cannot be detected automatically (use `Keep` or **Protected sites** for those).
- **Folder Sync & Session Snapshots:** Choose any local or cloud-synced directory (iCloud Drive, Google Drive, OneDrive, Dropbox, Syncthing) in **Settings** -> **Folder Sync** to sync session snapshots (`snapshots/`, `index.json`, `index-parts/`) and settings (`config-v2.json`). The budget type and the fixed GB budget stay on each computer. Enabling Folder Sync copies your existing saved sessions into the selected folder and enables scheduled, window-close and pre-restore backups when automatic captures are on. The automatic snapshot interval is configurable from `1` to `1440` minutes (default `5` minutes). Your device name defaults to and follows the computer's hostname automatically, and can be overridden in Settings.

### Backup limits and remote deletion

TabCurb saves up to 2,000 tabs per snapshot. If more tabs qualify, it skips the capture and keeps your previous backups. URLs longer than 4,096 characters are omitted. The list marks a snapshot as **partial** when it omits those URLs or runs out of local storage.

Update TabCurb on every device before deleting snapshots remotely. Each remote deletion leaves a small file containing only the snapshot ID in the original device’s folder. Older versions can upload the deleted snapshot again. Give write access to the folder only to people you trust with your backups.

## Shortcuts

- `Alt+Shift+K` (`Option+Shift+K` on macOS): Open the TabCurb open-tabs palette (configurable at `chrome://extensions/shortcuts`).

## Development

Requirements: [Bun](https://bun.sh) and [Rust](https://rustup.rs) (only needed to build the native host from source).

```bash
bun install
bun run typecheck
bun test
bun run build        # outputs unpacked extension to dist/
bun run package      # creates dist/tabcurb-extension.zip
bun run test:rust    # runs native-host unit tests
bun x playwright-core install chromium --no-shell  # once for the UI test
bun run test:ui      # tests the unpacked extension in Chromium
```

To build and install the native host locally from source:

```bash
./native-host/install.sh --from-source <chrome-extension-id>
```

On Windows PowerShell:

```powershell
.\native-host\install.ps1 -FromSource <chrome-extension-id>
```

## License

[MIT](LICENSE)
