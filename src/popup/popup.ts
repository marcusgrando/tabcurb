import { CONFIG_STORAGE_KEY, KEPT_TABS_STORAGE_KEY, buildQuickUpdateCommand, siteHost } from "../shared/config.ts";
import type {
  BackgroundMessage,
  ChromeMemoryBreakdown,
  MemoryPressure,
  MemorySnapshot,
  OpenTabInfo,
  RestoreMode,
  SessionSnapshot,
  StatusPayload,
  UpdateAvailableInfo,
} from "../shared/types.ts";

type ActionResult = { ok: boolean; error?: string; confirmationRequired?: boolean };

const searchInput = document.getElementById("search-input") as HTMLInputElement;
const listEl = document.getElementById("tab-list") as HTMLElement;
const memoryBadge = document.getElementById("memory-badge") as HTMLElement;
const memorySource = document.getElementById("memory-source") as HTMLElement;
const memoryBar = document.getElementById("memory-bar") as HTMLElement;
const memorySegments = document.getElementById("memory-segments") as HTMLElement;
const memoryLegend = document.getElementById("memory-legend") as HTMLElement;
const btnBreakdown = document.getElementById("btn-breakdown") as HTMLButtonElement;
const memoryBreakdownPanel = document.getElementById("memory-breakdown") as HTMLElement;
const statLoaded = document.getElementById("stat-loaded") as HTMLElement;
const statDiscarded = document.getElementById("stat-discarded") as HTMLElement;
const panel = location.pathname === "/sidepanel.html";
document.body.classList.toggle("panel", panel);
const btnPanel = document.getElementById("btn-panel") as HTMLButtonElement;
const btnSave = document.getElementById("btn-save-session") as HTMLButtonElement;
const btnProtect = document.getElementById("btn-protect-site") as HTMLButtonElement;
const draftWarning = document.getElementById("draft-warning") as HTMLDialogElement;
const draftPage = document.getElementById("draft-page") as HTMLElement;
let currentWindowId: number | undefined;
const btnDiscard = document.getElementById("btn-discard") as HTMLButtonElement;
const btnOptions = document.getElementById("btn-options") as HTMLButtonElement;
const actionStatus = document.getElementById("action-status") as HTMLElement;
const recoveryBanner = document.getElementById("recovery-banner") as HTMLElement;
const recoveryText = document.getElementById("recovery-text") as HTMLElement;
const btnRestoreSession = document.getElementById("btn-restore-session") as HTMLButtonElement;
const updateBanner = document.getElementById("update-banner") as HTMLElement;
const updateLink = document.getElementById("update-link") as HTMLAnchorElement;
const btnCopyUpdate = document.getElementById("btn-copy-update") as HTMLButtonElement;
const btnDismissUpdate = document.getElementById("btn-dismiss-update") as HTMLButtonElement;

let recoverableSnapshot: StatusPayload["recoverableSnapshot"] = null;
let updateAvailable: UpdateAvailableInfo | null = null;
let breakdownExpanded = false;

const CLOSE_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

let openTabs: OpenTabInfo[] = [];
// The tabs and rows of the last render, in display order.
let visibleTabs: OpenTabInfo[] = [];
let rows: HTMLElement[] = [];
let selectedIndex = 0;

const PRESSURE_LABELS: Record<MemoryPressure, string> = { normal: "Normal", moderate: "Moderate", critical: "Critical" };

function formatGb(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatMb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

function formatTabMemory(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  if (bytes >= 1024 * 1024 * 1024) return formatGb(bytes);
  return formatMb(bytes);
}

function buildServicesSummary(bd: ChromeMemoryBreakdown): string | null {
  const entries: Array<{ label: string; bytes: number }> = [
    { label: "Video", bytes: bd.videoCaptureServiceBytes },
    { label: "Network", bytes: bd.networkServiceBytes },
    { label: "Storage", bytes: bd.storageServiceBytes },
    { label: "Audio", bytes: bd.audioServiceBytes },
  ]
    .filter((entry) => entry.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  const parts = entries.map((entry) => `${entry.label} ${formatTabMemory(entry.bytes)}`);
  const known =
    bd.videoCaptureServiceBytes + bd.networkServiceBytes + bd.storageServiceBytes + bd.audioServiceBytes;
  const remaining = Math.max(0, bd.servicesBytes - known);
  if (remaining > 0 && parts.length > 0) parts.push(`Other ${formatTabMemory(remaining)}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function formatTopSizes(sizes: number[], total = sizes.length): string | null {
  const positive = sizes.filter((bytes) => Number.isFinite(bytes) && bytes > 0);
  if (positive.length === 0) return null;
  const shown = positive.slice(0, 3).map((bytes) => formatTabMemory(bytes));
  const extra = total - shown.length;
  return extra > 0 ? `${shown.join(", ")}, +${extra}` : shown.join(", ");
}

function formatExtensionHelpers(
  helpers: ChromeMemoryBreakdown["extensionHelpers"],
  limit = 3,
): string | null {
  const positive = helpers.filter((h) => h.name && Number.isFinite(h.bytes) && h.bytes > 0);
  if (positive.length === 0) return null;
  const shown = positive.slice(0, limit).map((h) => `${h.name} ${formatTabMemory(h.bytes)}`);
  const extra = positive.length - shown.length;
  return extra > 0 ? `${shown.join(" · ")} · +${extra}` : shown.join(" · ");
}

function formatIncognitoSub(bd: ChromeMemoryBreakdown): string {
  if (bd.incognitoTotalCount > bd.incognitoLoadedCount) {
    return `${bd.incognitoLoadedCount}/${bd.incognitoTotalCount} tabs`;
  }
  return `${bd.incognitoLoadedCount} loaded`;
}

function makeDot(colorVar: string): HTMLSpanElement {
  const dot = document.createElement("span");
  dot.className = "bd-dot";
  dot.style.background = `var(${colorVar})`;
  return dot;
}

function clearMemoryBreakdown(): void {
  memoryBar.classList.remove("hidden");
  memoryBar.parentElement?.classList.remove("over");
  memorySegments.classList.add("hidden");
  memorySegments.replaceChildren();
  memoryLegend.classList.add("hidden");
  memoryLegend.replaceChildren();
  btnBreakdown.classList.add("hidden");
  memoryBreakdownPanel.classList.add("hidden");
  memoryBreakdownPanel.replaceChildren();
}

function renderMemoryBreakdown(memory: MemorySnapshot, bd: ChromeMemoryBreakdown): void {
  const combinedOtherBytes = bd.servicesBytes + bd.otherBytes;
  const denom = Math.max(1, memory.budgetBytes, memory.usedBytes);
  const incognitoSub = formatIncognitoSub(bd);
  const segments: Array<{ label: string; bytes: number; colorVar: string; title: string }> = [
    {
      label: "Tabs",
      bytes: bd.tabsBytes,
      colorVar: "--seg-tabs",
      title: `Tabs (${bd.tabsCount} loaded): ${formatTabMemory(bd.tabsBytes)}`,
    },
    ...(bd.incognitoBytes > 0
      ? [
          {
            label: "Incognito",
            bytes: bd.incognitoBytes,
            colorVar: "--seg-incognito",
            title: `Incognito (${incognitoSub}): ${formatTabMemory(bd.incognitoBytes)}`,
          },
        ]
      : []),
    {
      label: "Extensions",
      bytes: bd.extensionsBytes,
      colorVar: "--seg-ext",
      title: `Extensions (${bd.extensionsCount} process${bd.extensionsCount === 1 ? "" : "es"}): ${formatTabMemory(bd.extensionsBytes)}`,
    },
    {
      label: "Browser",
      bytes: bd.browserBytes,
      colorVar: "--seg-browser",
      title: `Browser: ${formatTabMemory(bd.browserBytes)}`,
    },
    {
      label: "GPU",
      bytes: bd.gpuBytes,
      colorVar: "--seg-gpu",
      title: `GPU: ${formatTabMemory(bd.gpuBytes)}`,
    },
    {
      label: "Other",
      bytes: combinedOtherBytes,
      colorVar: "--seg-other",
      title: `Services + other renderers: ${formatTabMemory(combinedOtherBytes)}`,
    },
  ];

  memoryBar.classList.add("hidden");
  memoryBar.parentElement?.classList.remove("hidden");
  memoryBar.parentElement?.classList.toggle("over", memory.overBudget);
  memorySegments.classList.remove("hidden");
  memorySegments.replaceChildren();
  memoryLegend.classList.remove("hidden");
  memoryLegend.replaceChildren();

  for (const seg of segments) {
    if (seg.bytes <= 0) continue;
    const barSeg = document.createElement("div");
    barSeg.className = "bar-seg";
    barSeg.style.width = `${((seg.bytes / denom) * 100).toFixed(2)}%`;
    barSeg.style.background = `var(${seg.colorVar})`;
    barSeg.title = seg.title;
    memorySegments.appendChild(barSeg);

    const item = document.createElement("span");
    item.className = "legend-item";
    item.title = seg.title;
    const strong = document.createElement("strong");
    strong.textContent = formatTabMemory(seg.bytes);
    item.append(makeDot(seg.colorVar), `${seg.label} `, strong);
    memoryLegend.appendChild(item);
  }

  btnBreakdown.classList.remove("hidden");
  btnBreakdown.setAttribute("aria-expanded", String(breakdownExpanded));
  memoryBreakdownPanel.classList.toggle("hidden", !breakdownExpanded);
  memoryBreakdownPanel.replaceChildren();

  const servicesSummary = buildServicesSummary(bd);
  const grid = document.createElement("div");
  grid.className = "breakdown-grid";
  const detailRows: Array<{
    label: string;
    sub?: string;
    bytes: number;
    colorVar: string;
    tooltip?: string | null;
  }> = [
    { label: "Tabs", sub: `· ${bd.tabsCount}`, bytes: bd.tabsBytes, colorVar: "--seg-tabs" },
    ...(bd.incognitoBytes > 0 || bd.incognitoTotalCount > 0
      ? [
          {
            label: "Incognito",
            sub: `· ${incognitoSub}`,
            bytes: bd.incognitoBytes,
            colorVar: "--seg-incognito",
            tooltip: "Private tabs are measured in aggregate only and never saved or auto-slept",
          },
        ]
      : []),
    {
      label: "Extensions",
      sub: bd.extensionsCount > 0 ? `· ${bd.extensionsCount} proc` : undefined,
      bytes: bd.extensionsBytes,
      colorVar: "--seg-ext",
    },
    { label: "Browser", bytes: bd.browserBytes, colorVar: "--seg-browser" },
    { label: "GPU", bytes: bd.gpuBytes, colorVar: "--seg-gpu" },
    {
      label: "Services",
      sub: bd.servicesCount > 0 ? `· ${bd.servicesCount} proc` : undefined,
      bytes: bd.servicesBytes,
      colorVar: "--seg-other",
      tooltip: servicesSummary,
    },
    {
      label: "Other renderers",
      sub: bd.otherRenderersCount > 0 ? `· ${bd.otherRenderersCount} proc` : undefined,
      bytes: bd.otherBytes,
      colorVar: "--seg-other",
      tooltip: bd.incognitoAccess
        ? "Other profiles, DevTools, WebUI, service workers, or spare renderers"
        : "Other profiles, Incognito, DevTools, WebUI, service workers, or spare renderers",
    },
  ];

  for (const entry of detailRows) {
    const row = document.createElement("div");
    row.className = "bd-row";
    if (entry.tooltip) row.title = entry.tooltip;

    const left = document.createElement("span");
    left.className = "bd-left";
    left.append(makeDot(entry.colorVar), entry.label);
    if (entry.sub) {
      const sub = document.createElement("span");
      sub.className = "bd-sub";
      sub.textContent = entry.sub;
      left.append(" ", sub);
    }

    const val = document.createElement("span");
    val.className = "bd-val";
    val.textContent = formatTabMemory(entry.bytes);

    row.append(left, val);
    grid.appendChild(row);
  }

  const subDetails: Array<{ label: string; value: string }> = [];
  const extProcsText = formatTopSizes(bd.extensionProcessBytes);
  if (extProcsText) subDetails.push({ label: "Extensions:", value: extProcsText });
  const extHelpersText = formatExtensionHelpers(bd.extensionHelpers);
  if (extHelpersText) subDetails.push({ label: "Ext. helpers:", value: extHelpersText });
  if (servicesSummary) subDetails.push({ label: "Services:", value: servicesSummary });
  const otherProcsText = formatTopSizes(bd.otherRendererProcessBytes, bd.otherRenderersCount);
  if (otherProcsText) subDetails.push({ label: "Other renderers:", value: otherProcsText });

  const hintStack = document.createElement("div");
  hintStack.className = "bd-hint-stack";

  const hint = document.createElement("div");
  hint.className = "bd-hint";
  const hintText = document.createElement("span");
  hintText.textContent = "Per-extension names: Chrome Task Manager";
  const shortcut = document.createElement("span");
  if (typeof navigator !== "undefined" && /\bMac\b/i.test(navigator.userAgent)) {
    shortcut.textContent = "Window → Task Manager";
  } else {
    const k1 = document.createElement("kbd");
    k1.textContent = "Shift";
    const k2 = document.createElement("kbd");
    k2.textContent = "Esc";
    shortcut.append(k1, "+", k2);
  }
  hint.append(hintText, shortcut);
  hintStack.appendChild(hint);

  if (!bd.incognitoAccess && bd.otherBytes > 0) {
    const incogNote = document.createElement("div");
    incogNote.className = "bd-hint-note";
    incogNote.textContent =
      "Incognito tabs are counted in Other until you turn on Allow in Incognito in chrome://extensions.";
    hintStack.appendChild(incogNote);
  }

  if (subDetails.length > 0) {
    const detailsList = document.createElement("div");
    detailsList.className = "bd-details-list";
    for (const item of subDetails) {
      const line = document.createElement("div");
      line.className = "bd-detail-line";
      const lbl = document.createElement("span");
      lbl.className = "bd-detail-label";
      lbl.textContent = item.label;
      const val = document.createElement("span");
      val.className = "bd-detail-value";
      val.textContent = item.value;
      line.append(lbl, val);
      detailsList.appendChild(line);
    }
    memoryBreakdownPanel.append(grid, detailsList, hintStack);
  } else {
    memoryBreakdownPanel.append(grid, hintStack);
  }
}

function formatAge(timestamp: number): string {
  const diffMin = Math.max(1, Math.round((Date.now() - timestamp) / 60_000));
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.round(diffMin / 60);
  if (diffH < 48) return `${diffH}h ago`;
  return `${Math.round(diffH / 24)}d ago`;
}

function formatIdle(idleMinutes: number): string {
  if (idleMinutes < 1) return "now";
  if (idleMinutes < 60) return `${idleMinutes}m idle`;
  const hours = Math.round(idleMinutes / 60);
  return `${hours}h idle`;
}

function extractHost(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

function filteredOpenTabs(): OpenTabInfo[] {
  const q = searchInput.value.trim().toLowerCase();
  if (!q) return openTabs;
  return openTabs.filter(
    (tab) => tab.title.toLowerCase().includes(q) || tab.url.toLowerCase().includes(q),
  );
}

async function activateTab(tabId: number): Promise<void> {
  const updated = await chrome.tabs.update(tabId, { active: true });
  if (typeof updated?.windowId === "number") {
    await chrome.windows.update(updated.windowId, { focused: true }).catch(() => {});
  }
  if (!panel) window.close();
}

function showActionStatus(text: string): void {
  actionStatus.textContent = text;
  actionStatus.classList.remove("hidden");
}

let refreshId = 0;
async function refreshStatus(): Promise<void> {
  const id = ++refreshId;
  const [status, [active]]: [StatusPayload, chrome.tabs.Tab[]] = await Promise.all([
    chrome.runtime.sendMessage({ type: "get_status" }),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);
  if (refreshId !== id) return;
  const host = active && !active.incognito ? siteHost(active.url) : null;
  btnProtect.classList.toggle("hidden", !host);
  if (host && active?.id !== undefined) {
    const tabId = active.id;
    const protectedSite = status.config.allowlist.includes(host);
    btnProtect.textContent = protectedSite ? `Protected · ${host}` : `Protect ${host}`;
    btnProtect.title = protectedSite ? "Manage protected sites in Settings" : `Keep ${host} and its subdomains awake`;
    btnProtect.disabled = protectedSite;
    btnProtect.onclick = () => runAction(btnProtect, async () => {
      const result = await chrome.runtime.sendMessage<BackgroundMessage, ActionResult>({ type: "protect_site", tabId, host });
      return result.ok ? `Protected ${host} and its subdomains.` : result.error;
    });
  }
  openTabs = status.openTabs ?? [];
  statLoaded.textContent = String(status.loadedCount);
  statDiscarded.textContent = String(status.discardedCount);

  if (status.updateAvailable) {
    updateAvailable = status.updateAvailable;
    updateLink.textContent = `v${status.updateAvailable.latestVersion}`;
    updateLink.href = status.updateAvailable.releaseUrl;
    updateBanner.classList.remove("hidden");
  } else {
    updateAvailable = null;
    updateBanner.classList.add("hidden");
  }

  if (status.recoverableSnapshot) {
    recoverableSnapshot = status.recoverableSnapshot;
    const winSuffix =
      status.recoverableSnapshot.windowCount && status.recoverableSnapshot.windowCount > 1
        ? ` · ${status.recoverableSnapshot.windowCount} windows`
        : "";
    recoveryText.textContent = `Previous session saved (${status.recoverableSnapshot.tabCount} tabs${winSuffix} · ${formatAge(status.recoverableSnapshot.capturedAt)})`;
    recoveryBanner.classList.remove("hidden");
  } else {
    recoverableSnapshot = null;
    recoveryBanner.classList.add("hidden");
  }

  if (status.memory?.source === "system_memory") {
    // Without the Local Companion there is no budget to fill, only the system's pressure level.
    const pressure = status.memory.pressure ?? "normal";
    memorySource.textContent = status.online ? "System memory" : "System memory (offline)";
    memoryBadge.textContent = `${PRESSURE_LABELS[pressure]} · ${formatGb(status.memory.systemAvailableBytes)} free`;
    memoryBadge.classList.toggle("over", pressure === "critical");
    clearMemoryBreakdown();
    memoryBar.parentElement?.classList.add("hidden");
  } else if (status.memory) {
    const modeLabel = status.memory.metric === "pss" ? "Chrome PSS" : "Chrome RAM";
    memorySource.textContent = status.online ? modeLabel : `${modeLabel} (offline)`;
    memoryBadge.textContent = `${formatGb(status.memory.usedBytes)} / ${formatGb(status.memory.budgetBytes)} budget`;
    memoryBadge.classList.toggle("over", status.memory.overBudget);

    if (status.memoryBreakdown) {
      renderMemoryBreakdown(status.memory, status.memoryBreakdown);
    } else {
      clearMemoryBreakdown();
      const pct = Math.min(100, Math.round((status.memory.usedBytes / Math.max(1, status.memory.budgetBytes)) * 100));
      memoryBar.parentElement?.classList.remove("hidden");
      memoryBar.style.width = `${pct}%`;
      memoryBar.classList.toggle("over", status.memory.overBudget);
    }
  } else {
    memorySource.textContent = status.online ? "Memory usage" : "Memory usage (offline)";
    memoryBadge.textContent = "Unavailable";
    memoryBadge.classList.remove("over");
    clearMemoryBreakdown();
    memoryBar.style.width = "0%";
    memoryBar.classList.remove("over");
  }

  renderOpenTabs();
}

async function runAction(button: HTMLButtonElement, action: () => Promise<string | undefined>): Promise<void> {
  button.disabled = true;
  actionStatus.classList.add("hidden");
  try {
    const feedback = await action();
    if (feedback) showActionStatus(feedback);
  } catch (error) {
    showActionStatus(error instanceof Error ? error.message : "Action failed. Try again.");
  } finally {
    button.disabled = false;
    await refreshStatus();
  }
}

async function sleepTab(tab: OpenTabInfo): Promise<string | undefined> {
  const request: BackgroundMessage = { type: "discard_tab", tabId: tab.id };
  if (!tab.hasUnsavedForm) {
    const result = await chrome.runtime.sendMessage<BackgroundMessage, ActionResult>(request);
    if (!result.confirmationRequired) return result.ok ? undefined : result.error ?? "This tab cannot sleep right now.";
  }
  draftPage.textContent = tab.title || tab.url;
  draftWarning.returnValue = "cancel";
  const decision = new Promise<void>(resolve => draftWarning.addEventListener("close", () => resolve(), { once: true }));
  draftWarning.showModal();
  await decision;
  if (draftWarning.returnValue !== "confirm") return;
  const result = await chrome.runtime.sendMessage<BackgroundMessage, ActionResult>({ ...request, confirmedUrl: tab.url });
  if (!result.ok) return result.error ?? "The page changed or is protected. The tab stayed awake.";
}

function renderOpenTabs(): void {
  listEl.replaceChildren();
  const items = filteredOpenTabs();
  visibleTabs = items;
  rows = [];
  selectedIndex = Math.min(selectedIndex, Math.max(0, items.length - 1));

  if (items.length === 0) {
    searchInput.removeAttribute("aria-activedescendant");
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = searchInput.value.trim() ? "No open tabs match your filter." : "No open tabs.";
    listEl.appendChild(empty);
    return;
  }

  let group: HTMLDivElement;
  items.forEach((tab, index) => {
    if (items[index - 1]?.discarded !== tab.discarded) {
      const label = tab.discarded ? "Sleeping" : "Loaded";
      const heading = document.createElement("div");
      heading.className = "section-divider";
      heading.id = tab.discarded ? "sleeping-heading" : "loaded-heading";
      heading.textContent = label;
      group = document.createElement("div");
      if (tab.discarded) group.className = "sleeping-group";
      group.setAttribute("role", "group");
      group.setAttribute("aria-labelledby", heading.id);
      group.appendChild(heading);
      listEl.appendChild(group);
    }

    const row = document.createElement("div");
    row.className = `tab-item${tab.discarded ? " sleeping" : ""}${index === selectedIndex ? " selected" : ""}`;
    row.id = `tab-${tab.id}`;
    if (index === selectedIndex) searchInput.setAttribute("aria-activedescendant", row.id);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(index === selectedIndex));

    const main = document.createElement("div");
    main.className = "item-main";

    const title = document.createElement("div");
    title.className = "item-title";
    title.textContent = tab.title || tab.url;
    title.title = title.textContent;

    const metaParts: string[] = [];
    let metaTooltip: string | null = null;
    if (tab.isPwa) {
      metaParts.push("PWA");
    }
    const memBytes = tab.memoryBytes ?? tab.jsHeapBytes;
    const memSource = tab.memorySource ?? (tab.jsHeapBytes && tab.jsHeapBytes > 0 ? "js_heap" : null);
    if (tab.discarded) {
      metaParts.push("Sleeping");
    } else if (memBytes && memBytes > 0) {
      if (memSource === "process") {
        const sharedCount = tab.sharedProcessTabs ?? 1;
        if (sharedCount > 1) {
          metaParts.push(`~${formatTabMemory(memBytes)} · shared`);
          const totalBytes = tab.sharedProcessTotalBytes ?? memBytes * sharedCount;
          metaTooltip = `Shared Chrome renderer process: ${formatTabMemory(totalBytes)} across ${sharedCount} tabs`;
        } else {
          metaParts.push(formatTabMemory(memBytes));
        }
      } else {
        metaParts.push(`JS ${formatTabMemory(memBytes)}`);
        metaTooltip =
          "JS heap estimate only (excludes WASM, Web Workers, WebRTC, and GPU memory). Connect Local Companion for actual tab RAM.";
      }
    }
    metaParts.push(extractHost(tab.url), formatIdle(tab.idleMinutes));
    const meta = document.createElement("div");
    meta.className = "item-meta";
    meta.textContent = metaParts.join(" · ");
    if (metaTooltip) {
      meta.title = metaTooltip;
    }
    if (tab.discarded) {
      meta.insertAdjacentHTML("afterbegin", '<svg class="icon" aria-hidden="true"><use href="ui.svg#moon"/></svg>');
    }

    main.append(title, meta);

    row.addEventListener("click", async () => {
      await activateTab(tab.id);
    });

    const right = document.createElement("div");
    right.className = "item-right";

    if (tab.protectedReason && tab.protectedReason !== "Kept") {
      const pill = document.createElement("span");
      pill.className = "pill";
      pill.textContent = tab.protectedReason;
      if (tab.protectedReason === "Form") {
        pill.title = "Protected from automatic sleep because of pending form edits";
      }
      right.appendChild(pill);
    }

    if (tab.canKeep) {
      const keepBtn = document.createElement("button");
      keepBtn.className = `item-action${tab.kept ? " kept" : ""}`;
      keepBtn.type = "button";
      keepBtn.title = tab.kept
        ? "Stop keeping this tab always loaded"
        : "Keep this tab always loaded (never sleep)";
      keepBtn.textContent = tab.kept ? "Kept" : "Keep";
      keepBtn.addEventListener("click", async (event) => {
        event.stopPropagation();
        await runAction(keepBtn, async () => {
          const result = await chrome.runtime.sendMessage<BackgroundMessage, ActionResult>({ type: "set_keep_tab", tabId: tab.id, kept: !tab.kept });
          if (!result.ok) return result.error ?? "Could not change this tab’s protection.";
        });
      });
      right.appendChild(keepBtn);
    }

    if (tab.canSleep) {
      const sleepBtn = document.createElement("button");
      sleepBtn.className = "item-action";
      sleepBtn.type = "button";
      sleepBtn.title = tab.protectedReason === "Form"
        ? "Put this tab to sleep now (unsaved form edits will be lost)"
        : "Put this tab to sleep now to free RAM";
      sleepBtn.textContent = "Sleep";
      sleepBtn.addEventListener("click", async (event) => {
        event.stopPropagation();
        await runAction(sleepBtn, () => sleepTab(tab));
      });
      right.appendChild(sleepBtn);
    }

    if (tab.canClose) {
      const closeBtn = document.createElement("button");
      closeBtn.className = "item-close";
      closeBtn.type = "button";
      closeBtn.title = "Close tab";
      closeBtn.setAttribute("aria-label", "Close tab");
      closeBtn.innerHTML = CLOSE_ICON_SVG;
      closeBtn.addEventListener("click", async (event) => {
        event.stopPropagation();
        closeBtn.disabled = true;
        await chrome.runtime.sendMessage({ type: "close_tab", tabId: tab.id });
        await refreshStatus();
      });
      right.appendChild(closeBtn);
    }

    row.append(main, right);
    group.appendChild(row);
    rows.push(row);
  });
}

// Arrow keys only move the selection. Rebuilding every row costs tens of milliseconds per key with many tabs.
function moveSelection(next: number): void {
  const previous = rows[selectedIndex];
  previous?.classList.remove("selected");
  previous?.setAttribute("aria-selected", "false");
  selectedIndex = next;
  const row = rows[next];
  if (!row) return;
  row.classList.add("selected");
  row.setAttribute("aria-selected", "true");
  searchInput.setAttribute("aria-activedescendant", row.id);
  row.scrollIntoView({ block: "nearest" });
}

searchInput.addEventListener("input", () => {
  selectedIndex = 0;
  renderOpenTabs();
  listEl.scrollTop = 0;
});

searchInput.addEventListener("keydown", async (event) => {
  const count = visibleTabs.length;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (count > 0) {
      const step = event.key === "ArrowDown" ? 1 : -1;
      moveSelection((selectedIndex + step + count) % count);
    }
  } else if (event.key === "Enter") {
    event.preventDefault();
    const target = visibleTabs[selectedIndex];
    if (target) {
      await activateTab(target.id);
    }
  } else if (event.key === "Escape") {
    if (!panel) window.close();
    else {
      searchInput.value = "";
      renderOpenTabs();
    }
  }
});

btnPanel.addEventListener("click", async () => {
  if (currentWindowId === undefined) return;
  try {
    await chrome.sidePanel.open({ windowId: currentWindowId });
    window.close();
  } catch {
    showActionStatus("Could not open the side panel in this window.");
  }
});

btnSave.addEventListener("click", () => runAction(btnSave, async () => {
  const result = await chrome.runtime.sendMessage<BackgroundMessage, ActionResult & { snapshot?: SessionSnapshot }>({
    type: "capture_snapshot_now",
  });
  if (!result.snapshot) return result.error ?? "No web tabs available to save.";
  const { complete, tabCount } = result.snapshot;
  return `Saved ${complete ? "session" : "partial session"} (${tabCount} tabs). Restore it in Settings.`;
}));

btnDiscard.addEventListener("click", () => runAction(btnDiscard, async () => {
  if (currentWindowId === undefined) return "No current window.";
  const result = await chrome.runtime.sendMessage<BackgroundMessage, ActionResult & { discarded: number; failed: number }>({
    type: "sleep_others", windowId: currentWindowId,
  });
  if (!result.ok) return result.error;
  const count = result.discarded;
  const summary = count === 1 ? "Put 1 tab to sleep." : `Put ${count} tabs to sleep.`;
  return result.failed ? `${summary} Could not suspend ${result.failed}.` : summary;
}));

btnOptions.addEventListener("click", () => {
  void chrome.runtime.openOptionsPage();
});

btnBreakdown.addEventListener("click", () => {
  breakdownExpanded = !breakdownExpanded;
  btnBreakdown.setAttribute("aria-expanded", String(breakdownExpanded));
  memoryBreakdownPanel.classList.toggle("hidden", !breakdownExpanded);
});

async function executePopupRestore(mode: RestoreMode): Promise<void> {
  if (!recoverableSnapshot) return;
  const { id, relPath } = recoverableSnapshot;
  const res = (await chrome.runtime.sendMessage({
    type: "restore_snapshot",
    targetWindowId: (await chrome.windows.getCurrent()).id,
    relPath,
    id,
    mode,
  })) as { ok?: boolean; error?: string; restored?: number; skippedExisting?: number; windowsCreated?: number };
  await refreshStatus();
  if (!res?.ok) {
    showActionStatus(res?.error ?? "Restore failed. Try again.");
    return;
  }
  const winPart = res?.windowsCreated ? ` across ${res.windowsCreated} window(s)` : "";
  showActionStatus(`Restored ${res?.restored ?? 0} tab(s)${winPart} from previous session.`);
}

btnRestoreSession.addEventListener("click", () => {
  if (!recoverableSnapshot) return;
  const winCount = recoverableSnapshot.windowCount ?? 1;

  const existingChoice = recoveryBanner.querySelector(".recovery-choice");
  if (existingChoice) {
    existingChoice.remove();
    return;
  }

  btnRestoreSession.classList.add("hidden");
  const choice = document.createElement("div");
  choice.className = "recovery-choice";

  const winBtn = document.createElement("button");
  winBtn.type = "button";
  winBtn.className = "item-action";
  winBtn.textContent = winCount > 1 ? `Restore ${winCount} windows` : "New window";
  winBtn.addEventListener("click", async () => {
    winBtn.disabled = true;
    curBtn.disabled = true;
    await executePopupRestore("windows");
    choice.remove();
    btnRestoreSession.classList.remove("hidden");
  });

  const curBtn = document.createElement("button");
  curBtn.type = "button";
  curBtn.className = "item-action";
  curBtn.textContent = "Current window";
  curBtn.addEventListener("click", async () => {
    winBtn.disabled = true;
    curBtn.disabled = true;
    await executePopupRestore("current_window");
    choice.remove();
    btnRestoreSession.classList.remove("hidden");
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "item-action";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => {
    choice.remove();
    btnRestoreSession.classList.remove("hidden");
  });

  choice.append(winBtn, curBtn, cancelBtn);
  recoveryBanner.appendChild(choice);
});

btnDismissUpdate.innerHTML = CLOSE_ICON_SVG;

btnCopyUpdate.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(buildQuickUpdateCommand(updateAvailable?.latestVersion));
    btnCopyUpdate.textContent = "Copied";
    showActionStatus("Update command copied. Run it in Terminal, then click Reload in chrome://extensions.");
    setTimeout(() => {
      btnCopyUpdate.textContent = "Copy update command";
    }, 1800);
  } catch {
    btnCopyUpdate.textContent = "Copy failed";
  }
});

btnDismissUpdate.addEventListener("click", async () => {
  if (!updateAvailable) return;
  const version = updateAvailable.latestVersion;
  updateAvailable = null;
  updateBanner.classList.add("hidden");
  await chrome.runtime.sendMessage({ type: "dismiss_update", version });
});

async function init(): Promise<void> {
  currentWindowId = (await chrome.windows.getCurrent()).id;
  if (!panel && currentWindowId !== undefined && typeof chrome.sidePanel?.open === "function") btnPanel.classList.remove("hidden");
  if (panel) {
    let pending: number | undefined;
    const refresh = () => {
      window.clearTimeout(pending);
      pending = window.setTimeout(() => void refreshStatus(), 150);
    };
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onCreated.addListener(refresh);
    chrome.tabs.onRemoved.addListener(refresh);
    chrome.tabs.onReplaced.addListener(refresh);
    chrome.tabs.onUpdated.addListener((_id, change) => {
      if (change.title || change.url || change.status || change.discarded !== undefined ||
          change.audible !== undefined || change.pinned !== undefined || change.autoDiscardable !== undefined) refresh();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && (CONFIG_STORAGE_KEY in changes || KEPT_TABS_STORAGE_KEY in changes)) refresh();
    });
  }
  await refreshStatus();
  searchInput.focus();
}

void init();
