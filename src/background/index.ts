import {
  CONFIG_STORAGE_KEY,
  DEFAULT_CONFIG,
  isInternalUrl,
  siteHost,
  loadConfig,
  MAX_DISCARDS_WITHOUT_RELIEF,
  REOPEN_OPTIONS_KEY,
  SETUP_PENDING_KEY,
  saveConfig,
} from "../shared/config.ts";
import type {
  ActivityState,
  BackgroundMessage,
  OpenTabInfo,
  StatusPayload,
  TabCurbConfig,
  TabSummary,
  TabWeightSample,
} from "../shared/types.ts";
import { updateActionBadge } from "./badge.ts";
import {
  UPDATE_ALARM,
  UPDATE_CHECK_PERIOD_MINUTES,
  checkForUpdate,
  dismissUpdateVersion,
  getUpdateAvailable,
  getUpdateStatus,
  isExternallyManagedInstall,
} from "./update.ts";
import {
  computeOpenTabActions,
  getMemoryBand,
  isTabProtected,
  MAX_MEMORY_EVICTIONS_PER_PASS,
  planEvictions,
} from "./eviction.ts";
import { reconcileFormObserver } from "./form-observer.ts";
import {
  bootstrapUploadObserver,
  checkTabHasActiveUpload,
  forgetTabUploads,
  getUploadingTabIds,
  hasLiveUploadProtectionForTab,
  hasUploadProtectionPermission,
  migrateTabUploads,
  registerUploadTab,
  reconcileUploadObserver,
} from "./upload-observer.ts";
import {
  getMemorySnapshot,
  hasNativeMessagingPermission,
  loadPressureEpisode,
  nextPressureEpisode,
  pingNativeHost,
  savePressureEpisode,
} from "./memory.ts";
import {
  computeChromeMemoryBreakdown,
  measureIncognitoProcessMemory,
  measureTabProcessMemory,
  mergeProcessMemorySamples,
  type IncognitoProcessMemory,
  type TabProcessMemory,
} from "./process-memory.ts";
import {
  checkTabLiveProtection,
  clearSampleCache,
  computeFallbackWeightBytes,
  hasHostAccessPermission,
  loadCachedWeights,
  sampleTabFormsOnly,
  sampleTabWeights,
} from "./sampler.ts";
import {
  adoptDeviceHistory,
  captureSessionSnapshot,
  clearSnapshots,
  setSyncFolder,
  deleteSnapshot,
  findRecoverableSnapshot,
  getSnapshotDetails,
  isRestoreInFlight,
  listAllSnapshots,
  loadSnapshots,
  restoreSessionSnapshot,
  runSerializedWithSnapshots,
  syncLocalSnapshots,
} from "./session.ts";
import {
  detectSyncFolders,
  enqueueConfigMutation,
  getSyncStatus,
  getLocalConfigVersion,
  isFolderSyncOptedIn,
  listSyncedDevices,
  loadDeviceIdentity,
  pickSyncFolder,
  pullConfigFromSync,
  removeSyncedDevice,
  setDeviceName,
  setLocalConfigVersion,
  setLastSyncAt,
  uninstallNativeHost,
} from "./sync.ts";
import {
  clearKeptTabIds,
  enqueueActivityUpdate,
  getTabLastActiveAt,
  loadActivityState,
  loadKeptTabIds,
  reconcileActivityOnStartup,
  recordTabVisit,
  removeKeptTabId,
  removeTrackedTab,
  replaceKeptTabId,
  replaceTrackedTab,
  saveActivityState,
  syncActiveTabs,
  setKeptTab,
  toTabSummary,
} from "./tracker.ts";
import {
  cacheWindowTabs,
  forgetWindowTab,
  popClosedWindow,
  updateCachedActiveTab,
  updateCachedTabGroup,
  updateCachedTabKept,
  updateCachedTabMoved,
  updateCachedWindowBounds,
} from "./window-cache.ts";

const SWEEP_ALARM = "tabCurb.sweep";
const SWEEP_PERIOD_MINUTES = 0.5;
const SYNC_INTERVAL_MS = 5 * 60 * 1000;
let sweepInFlight = false;
let sweepPromise: Promise<{ discarded: number }> | null = null;
const privateStorage = Promise.all([
  chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
  chrome.storage.session?.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }),
]);
const LAST_SYNC_ATTEMPT_KEY = "tabCurb.lastSyncAttempt";
const STARTUP_RECONCILED_KEY = "tabCurb.startupReconciled";
const STARTUP_STATE_KEY = "tabCurb.startupState";
const STARTUP_SETTLE_WINDOW_MS = 15_000;
const STARTUP_FOLLOWUP_DEBOUNCE_MS = 300;
let startupReconciled = false;

interface StartupSweepState {
  until: number;
  touchedTabIds: number[];
}

// undefined = not yet loaded from session storage; null = inactive or expired.
let startupState: StartupSweepState | null | undefined = undefined;
const preStartupTouchedTabIds = new Set<number>();
const startupFailedCompleteTabIds = new Set<number>();
let startupFollowUpTimer: ReturnType<typeof setTimeout> | null = null;

async function persistStartupState(state: StartupSweepState | null): Promise<void> {
  startupState = state;
  if (!chrome.storage?.session) return;
  try {
    if (state) {
      await chrome.storage.session.set({ [STARTUP_STATE_KEY]: state });
    } else {
      await chrome.storage.session.remove(STARTUP_STATE_KEY);
    }
  } catch {
    // Session storage is best-effort transient state.
  }
}

async function getActiveStartupState(now = Date.now()): Promise<StartupSweepState | null> {
  if (startupState === null) return null;
  if (startupState !== undefined) {
    if (now >= startupState.until) {
      if (startupFollowUpTimer !== null) {
        clearTimeout(startupFollowUpTimer);
        startupFollowUpTimer = null;
      }
      startupFailedCompleteTabIds.clear();
      void persistStartupState(null);
      return null;
    }
    return startupState;
  }
  if (!chrome.storage?.session?.get) {
    startupState = null;
    return null;
  }
  try {
    const stored = await chrome.storage.session.get([STARTUP_STATE_KEY, STARTUP_RECONCILED_KEY]);
    if (stored[STARTUP_RECONCILED_KEY]) {
      startupReconciled = true;
    }
    const raw = stored[STARTUP_STATE_KEY] as Partial<StartupSweepState> | undefined;
    if (
      raw &&
      typeof raw.until === "number" &&
      Number.isFinite(raw.until) &&
      now < raw.until &&
      Array.isArray(raw.touchedTabIds)
    ) {
      const touched = raw.touchedTabIds.filter((id): id is number => typeof id === "number" && Number.isFinite(id));
      for (const id of preStartupTouchedTabIds) {
        if (!touched.includes(id)) touched.push(id);
      }
      preStartupTouchedTabIds.clear();
      startupState = { until: raw.until, touchedTabIds: touched };
      return startupState;
    }
  } catch {
    // Fall through to inactive.
  }
  if (startupReconciled) {
    preStartupTouchedTabIds.clear();
  }
  startupState = null;
  return null;
}

function isStartupTabTouched(tabId: number): boolean {
  return preStartupTouchedTabIds.has(tabId) || Boolean(startupState?.touchedTabIds.includes(tabId));
}

function markStartupTabTouched(tabId: number): void {
  if (startupState === null && startupReconciled) return;
  if (startupState) {
    if (!startupState.touchedTabIds.includes(tabId)) {
      const next: StartupSweepState = {
        until: startupState.until,
        touchedTabIds: [...startupState.touchedTabIds, tabId],
      };
      void persistStartupState(next);
    }
    return;
  }
  preStartupTouchedTabIds.add(tabId);
  if (startupState === undefined) {
    void getActiveStartupState().then((active) => {
      if (active && !active.touchedTabIds.includes(tabId)) {
        void persistStartupState({
          until: active.until,
          touchedTabIds: [...active.touchedTabIds, tabId],
        });
      }
    });
  }
}

function replaceStartupTouchedTabId(oldTabId: number, newTabId: number): void {
  startupFailedCompleteTabIds.delete(oldTabId);
  if (oldTabId === newTabId) return;
  if (preStartupTouchedTabIds.delete(oldTabId)) {
    preStartupTouchedTabIds.add(newTabId);
  }
  if (startupState?.touchedTabIds.includes(oldTabId)) {
    const nextTouched = startupState.touchedTabIds.filter((id) => id !== oldTabId);
    if (!nextTouched.includes(newTabId)) nextTouched.push(newTabId);
    void persistStartupState({ until: startupState.until, touchedTabIds: nextTouched });
  }
}

async function startStartupWindow(now = Date.now()): Promise<void> {
  if (startupFollowUpTimer !== null) {
    clearTimeout(startupFollowUpTimer);
    startupFollowUpTimer = null;
  }
  startupFailedCompleteTabIds.clear();
  const touchedTabIds = [...preStartupTouchedTabIds];
  preStartupTouchedTabIds.clear();
  await persistStartupState({ until: now + STARTUP_SETTLE_WINDOW_MS, touchedTabIds });
}

async function clearStartupWindow(): Promise<void> {
  if (startupFollowUpTimer !== null) {
    clearTimeout(startupFollowUpTimer);
    startupFollowUpTimer = null;
  }
  preStartupTouchedTabIds.clear();
  startupFailedCompleteTabIds.clear();
  await persistStartupState(null);
}

function scheduleStartupFollowUp(): void {
  // Coalesce bursts without resetting endlessly so large session restores shed RAM progressively.
  if (startupFollowUpTimer !== null) return;
  startupFollowUpTimer = setTimeout(() => {
    startupFollowUpTimer = null;
    void (async () => {
      try {
        const config = await loadConfig();
        if (!config.startupSweep) {
          await clearStartupWindow();
          return;
        }
        const res = await runSweep("startup", { followUp: true });
        if (res.discarded > 0) {
          void refreshActionBadge(config).catch(() => {});
        }
      } catch {
        // Best-effort startup follow-up sweep.
      }
    })();
  }, STARTUP_FOLLOWUP_DEBOUNCE_MS);
}

async function isStartupReconciled(): Promise<boolean> {
  if (startupReconciled) return true;
  if (!chrome.storage?.session?.get) return true;
  const stored = await chrome.storage.session.get(STARTUP_RECONCILED_KEY);
  if (stored[STARTUP_RECONCILED_KEY]) {
    startupReconciled = true;
    return true;
  }
  return false;
}

async function markStartupReconciled(): Promise<void> {
  startupReconciled = true;
  if (chrome.storage?.session?.set) {
    await chrome.storage.session.set({ [STARTUP_RECONCILED_KEY]: true });
  }
}

function syncConfig() {
  return pullConfigFromSync(loadConfig, async remote => {
    await runSerializedWithSnapshots(() => saveConfig(remote));
  });
}

async function runPeriodicSync(
  force = false,
): Promise<{ ok: boolean; configUpdated: boolean }> {
  const now = Date.now();
  try {
    if (!(await isFolderSyncOptedIn())) return { ok: true, configUpdated: false };
    if (!force) {
      const stored = await chrome.storage.session.get(LAST_SYNC_ATTEMPT_KEY);
      const last = stored[LAST_SYNC_ATTEMPT_KEY];
      if (typeof last === "number" && now >= last && now - last < SYNC_INTERVAL_MS) {
        return { ok: true, configUpdated: false };
      }
    }
    await chrome.storage.session.set({ [LAST_SYNC_ATTEMPT_KEY]: now });
    const configRes = await syncConfig();
    const snapRes = await syncLocalSnapshots(now);
    const ok = configRes.ok && snapRes.ok;
    if (ok) await setLastSyncAt(now);
    return {
      ok,
      configUpdated: configRes.updated,
    };
  } catch {
    return { ok: false, configUpdated: false };
  }
}

async function maybeReopenOptions(): Promise<void> {
  try {
    const stored = await chrome.storage.local.get(REOPEN_OPTIONS_KEY);
    if (stored[REOPEN_OPTIONS_KEY]) {
      await chrome.storage.local.remove(REOPEN_OPTIONS_KEY);
      await chrome.runtime.openOptionsPage();
    }
  } catch {
    // Best-effort reopen after optional-permission reload.
  }
}

function isBrowserOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

async function queryAllTabs(updateCache = true): Promise<TabSummary[]> {
  return enqueueActivityUpdate(async () => {
    const [tabs, keptIds] = await Promise.all([chrome.tabs.query({}), loadKeptTabIds()]);
    const summaries: TabSummary[] = [];
    for (const tab of tabs) {
      const summary = toTabSummary(tab, keptIds);
      if (summary) summaries.push(summary);
    }
    const activeSplits = new Map<number, number>();
    for (const tab of summaries) {
      if (tab.active && tab.splitViewId !== undefined && tab.splitViewId >= 0) {
        activeSplits.set(tab.windowId, tab.splitViewId);
      }
    }
    for (const tab of summaries) {
      tab.visibleSplit = tab.splitViewId !== undefined && activeSplits.get(tab.windowId) === tab.splitViewId;
    }
    if (updateCache) {
      await cacheWindowTabs(summaries);
    }
    return summaries;
  });
}

async function discardTabSafely(
  tabId: number,
  config: TabCurbConfig,
  mode: "manual" | "automatic" | "startup" | "others",
  options: { plannedLastActiveAt?: number; confirmedUrl?: string; windowId?: number } = {},
): Promise<{ ok: boolean; confirmationRequired?: boolean }> {
  const { plannedLastActiveAt, confirmedUrl, windowId } = options;
  const protectionOpts = mode === "startup" ? { ignoreLoading: true } : undefined;
  const [initialRaw, initialKeptIds] = await Promise.all([chrome.tabs.get(tabId), loadKeptTabIds()]);
  const initialLive = toTabSummary(initialRaw, initialKeptIds);
  if (!initialLive || initialLive.discarded) return { ok: false };
  if (mode === "startup" && isStartupTabTouched(tabId)) return { ok: false };
  if (
    (mode === "manual"
      ? !computeOpenTabActions(initialLive, config).canSleep
      : isTabProtected(initialLive, config, undefined, false, protectionOpts)) ||
    hasLiveUploadProtectionForTab(tabId)
  ) {
    return { ok: false };
  }
  let liveSample: TabWeightSample | undefined;
  // Startup sweeps only target untouched restored background tabs, which cannot hold
  // in-session unsaved form edits, Picture-in-Picture, or screen sharing; skipping
  // executeScript avoids 500 ms fail-closed timeouts under browser-launch CPU contention.
  if (mode !== "startup") {
    const liveProtection = await checkTabLiveProtection(tabId, config.protectUnsavedForms);
    // Fail closed when live inspection times out so a busy tab or slow third-party iframe
    // never loses unsaved forms, Picture-in-Picture, or screen sharing.
    if (liveProtection.timedOut) {
      return { ok: false };
    }
    liveSample = {
      jsHeapBytes: 0,
      domNodes: 0,
      mediaNodes: 0,
      weightMultiplier: 1,
      sampledAt: Date.now(),
      hasUnsavedForm: liveProtection.hasUnsavedForm,
      isVisible: liveProtection.isVisible,
      hasPictureInPicture: liveProtection.hasPictureInPicture,
    };
  }
  return enqueueActivityUpdate(async () => {
    const [raw, keptIds] = await Promise.all([chrome.tabs.get(tabId), loadKeptTabIds()]);
    const live = toTabSummary(raw, keptIds);
    if (!live || live.discarded) return { ok: false };
    if (mode === "startup" && isStartupTabTouched(tabId)) return { ok: false };
    if (mode === "others" && (live.windowId !== windowId || live.active)) return { ok: false };
    if (confirmedUrl !== undefined && live.url !== confirmedUrl) return { ok: false };
    if (mode === "manual" && live.active && (await chrome.windows.get(live.windowId)).focused) return { ok: false };
    // A pane can become visible while we inspect a draft, even without a tab activation on this side.
    if (!live.active && live.splitViewId !== undefined && live.splitViewId >= 0) {
      const active = await chrome.tabs.query({ windowId: live.windowId, active: true });
      if (active.some(tab => tab.active && tab.windowId === live.windowId && toTabSummary(tab)?.splitViewId === live.splitViewId)) {
        return { ok: false };
      }
    }
    if (
      mode === "manual"
        ? !computeOpenTabActions(live, config, liveSample).canSleep
        : isTabProtected(live, config, liveSample, false, protectionOpts)
    ) {
      return { ok: false };
    }
    if (mode === "manual" && liveSample?.hasUnsavedForm && config.protectUnsavedForms && confirmedUrl === undefined) {
      return { ok: false, confirmationRequired: true };
    }
    if (plannedLastActiveAt !== undefined) {
      // A tab used during form inspection must be ranked again on the next pass.
      const state = await loadActivityState({ includeUrlHistory: false });
      if (getTabLastActiveAt(state, live, 0) !== plannedLastActiveAt) return { ok: false };
    }
    // Always consult the live upload observer (not a snapshot config captured earlier in a sweep)
    // and re-check synchronous in-flight/cooldown protection immediately before chrome.tabs.discard.
    if ((await checkTabHasActiveUpload(tabId)) || hasLiveUploadProtectionForTab(tabId)) {
      return { ok: false };
    }
    const discardedTab = await chrome.tabs.discard(tabId);
    if (discardedTab && discardedTab.discarded === false) {
      return { ok: false };
    }
    const nextTabId = discardedTab?.id;
    if (typeof nextTabId === "number" && nextTabId !== tabId) {
      const state = await loadActivityState({ includeUrlHistory: false });
      const replaced = replaceTrackedTab(state, tabId, nextTabId);
      if (replaced !== state) await saveActivityState(replaced, state);
      await replaceKeptTabId(tabId, nextTabId);
    }
    return { ok: true };
  });
}

async function sleepOthers(windowId: number) {
  const config = await loadConfig();
  if (config.skipWhenOffline && !isBrowserOnline()) return { ok: false, error: "Sleep is paused while offline." };
  const tabs = await queryAllTabs(false);
  let discarded = 0;
  let failed = 0;
  for (const tab of tabs) {
    if (tab.windowId !== windowId || tab.active || tab.visibleSplit || tab.discarded || isTabProtected(tab, config)) continue;
    if (isRestoreInFlight() || (config.skipWhenOffline && !isBrowserOnline())) break;
    try {
      if ((await discardTabSafely(tab.id, config, "others", { windowId })).ok) discarded++;
    } catch {
      // A closed tab must not cancel the rest of the window.
      failed++;
    }
  }
  return { ok: true, discarded, failed };
}

async function ensureAlarm(): Promise<void> {
  const [existingSweep, existingUpdate, externallyManaged] = await Promise.all([
    chrome.alarms.get(SWEEP_ALARM),
    chrome.alarms.get(UPDATE_ALARM),
    isExternallyManagedInstall(),
  ]);
  if (!existingSweep || existingSweep.periodInMinutes !== SWEEP_PERIOD_MINUTES) {
    await chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: SWEEP_PERIOD_MINUTES });
  }
  if (externallyManaged) {
    if (existingUpdate) {
      await chrome.alarms.clear(UPDATE_ALARM);
    }
  } else if (!existingUpdate || existingUpdate.periodInMinutes !== UPDATE_CHECK_PERIOD_MINUTES) {
    await chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: UPDATE_CHECK_PERIOD_MINUTES });
  }
}

const EVENT_SWEEP_COOLDOWN_MS = 5_000;
let lastEventSweepAt = 0;

async function maybeCheckForUpdate(force = false): Promise<void> {
  if (await isExternallyManagedInstall()) return;
  if (!isBrowserOnline()) return;
  const config = await loadConfig();
  if (!config.checkForUpdates) return;
  await checkForUpdate({ force });
}

async function refreshActionBadge(existingConfig?: TabCurbConfig): Promise<void> {
  const config = existingConfig ?? (await loadConfig());
  const online = isBrowserOnline();
  const [tabs, memory, updateAvailable] = await Promise.all([
    queryAllTabs(false),
    getMemorySnapshot(config, Date.now()),
    getUpdateAvailable(config.checkForUpdates),
  ]);
  const loadedCount = tabs.filter((t) => !t.discarded).length;
  await updateActionBadge(
    memory,
    loadedCount,
    online,
    {
      idleRatio: config.idleEvictionPercent / 100,
      sizeRatio: config.sizeEvictionPercent / 100,
    },
    updateAvailable,
  );
}

async function maybeRunEventSweep(): Promise<void> {
  const now = Date.now();
  if (now >= lastEventSweepAt && now - lastEventSweepAt < EVENT_SWEEP_COOLDOWN_MS) return;
  lastEventSweepAt = now;
  await runSweep("sweep", { periodic: false });
}

async function runSweep(
  mode: "sweep" | "startup" = "sweep",
  options: { periodic?: boolean; followUp?: boolean } = {},
): Promise<{ discarded: number }> {
  while (mode === "startup" && sweepPromise) {
    await sweepPromise;
  }
  if (sweepInFlight || isRestoreInFlight()) return { discarded: 0 };
  sweepInFlight = true;
  const periodic = options.periodic ?? true;
  const followUp = options.followUp ?? false;

  const task = (async (): Promise<{ discarded: number }> => {
  try {
    const now = Date.now();
    const config = await loadConfig();
    const tabs = await queryAllTabs(periodic || mode === "startup");
    let activity!: ActivityState;

    await enqueueActivityUpdate(async () => {
      const loaded = await loadActivityState({ includeUrlHistory: mode === "startup" });
      activity =
        mode === "startup"
          ? reconcileActivityOnStartup(loaded, tabs, now)
          : syncActiveTabs(loaded, tabs, now);
      if (mode === "startup" || activity !== loaded) {
        await saveActivityState(activity, loaded);
      }
    });

    const memory = mode === "startup" ? null : await getMemorySnapshot(config, now);
    const online = isBrowserOnline();

    // Sample eligible loaded tabs in the size band to sort by weight; in the idle band, unsaved-form check runs per candidate.
    const uploadingTabIds = config.protectActiveUploads ? await getUploadingTabIds(now) : new Set<number>();
    const eligibleLoaded = tabs.filter(
      (t) => !t.discarded && !isTabProtected(t, config, undefined, uploadingTabIds.has(t.id)),
    );
    const band = getMemoryBand(memory, config.idleEvictionPercent / 100, config.sizeEvictionPercent / 100);
    const atSizeBand = band === "size";
    const storedEpisode = memory ? await loadPressureEpisode() : null;
    const episode = memory ? nextPressureEpisode(storedEpisode, memory) : null;
    const passLimit = episode
      ? Math.min(MAX_MEMORY_EVICTIONS_PER_PASS, Math.max(0, MAX_DISCARDS_WITHOUT_RELIEF - episode.discards))
      : MAX_MEMORY_EVICTIONS_PER_PASS;
    const shouldSample =
      mode === "sweep" && online && eligibleLoaded.length > 1 && atSizeBand && passLimit > 0 && config.weightedEviction;
    // Prefer real per-renderer OS memory from the Local Companion + webNavigation (no JS injection needed).
    // Fall back to page JS/DOM/media sampling when the companion is absent, older, or cannot match tabs.
    let weights = new Map<number, TabWeightSample>();
    if (shouldSample) {
      if (memory?.renderers) {
        const protectedIds = new Set(
          tabs.filter((t) => isTabProtected(t, config, undefined, uploadingTabIds.has(t.id))).map((t) => t.id),
        );
        const processMemory = await measureTabProcessMemory(tabs, memory.renderers, protectedIds);
        if (eligibleLoaded.some((t) => processMemory.has(t.id))) {
          weights = mergeProcessMemorySamples(weights, processMemory, now);
        }
      }
      if (weights.size === 0) {
        // Size-band ranking only needs weights; discardTabSafely performs a fresh live form check before discarding.
        weights = await sampleTabWeights(eligibleLoaded, now, config.protectUnsavedForms, false);
      }
    }

    const evictions = planEvictions({
      tabs,
      activity,
      weights,
      uploadingTabIds,
      config,
      memory,
      now,
      mode,
      isOnline: online,
      maxEvictions: mode === "sweep" ? Infinity : undefined,
    });

    const activeStartup = mode === "startup" ? await getActiveStartupState(now) : null;
    const touchedIds = new Set<number>([
      ...preStartupTouchedTabIds,
      ...(activeStartup?.touchedTabIds ?? []),
    ]);

    let discarded = 0;
    for (const tab of evictions) {
      if (mode === "sweep" && discarded >= passLimit) break;
      if (
        mode === "startup" &&
        (touchedIds.has(tab.id) ||
          isStartupTabTouched(tab.id) ||
          (tab.status === "complete" && startupFailedCompleteTabIds.has(tab.id)))
      ) {
        continue;
      }
      try {
        const plannedLastActiveAt = mode === "sweep" && !atSizeBand ? getTabLastActiveAt(activity, tab, 0) : undefined;
        const discardMode = mode === "startup" ? "startup" : "automatic";
        if ((await discardTabSafely(tab.id, config, discardMode, { plannedLastActiveAt })).ok) {
          discarded++;
        } else if (mode === "startup" && tab.status === "complete" && !isStartupTabTouched(tab.id)) {
          startupFailedCompleteTabIds.add(tab.id);
        }
      } catch {
        if (mode === "startup" && tab.status === "complete") {
          startupFailedCompleteTabIds.add(tab.id);
        }
        // Tab may have become active, closed, or non-discardable concurrently.
      }
    }

    if (mode === "startup" && !followUp) {
      // Protect tabs that were already active when Chrome opened so switching away
      // during the startup settle window does not immediately discard them.
      for (const tab of tabs) {
        if (tab.active) markStartupTabTouched(tab.id);
      }
    }

    const nextEpisode = episode && { ...episode, discards: episode.discards + discarded };
    if (mode === "sweep" && JSON.stringify(nextEpisode) !== JSON.stringify(storedEpisode)) {
      await savePressureEpisode(nextEpisode);
    }

    if (!followUp) {
      const loadedCount = Math.max(0, tabs.filter((t) => !t.discarded).length - discarded);
      const badgeThresholds = {
        idleRatio: config.idleEvictionPercent / 100,
        sizeRatio: config.sizeEvictionPercent / 100,
      };
      const updateAvailable = await getUpdateAvailable(config.checkForUpdates);
      await updateActionBadge(memory, loadedCount, online, badgeThresholds, updateAvailable);
    }

    if (mode === "sweep" && periodic && config.enableSessionSnapshots && (await isFolderSyncOptedIn())) {
      try {
        await captureSessionSnapshot(tabs, { now, activity, intervalMinutes: config.snapshotIntervalMinutes });
      } catch {
        // Snapshot persistence is best-effort and must never fail a sweep.
      }
    }

    if (mode === "sweep" && periodic) {
      void runPeriodicSync(false);
    }

    return { discarded };
  } finally {
    sweepInFlight = false;
    sweepPromise = null;
  }
  })();
  sweepPromise = task;
  return task;
}

async function buildStatus(includeTabs = true): Promise<StatusPayload> {
  const now = Date.now();
  const online = isBrowserOnline();
  const config = await loadConfig();
  const [tabs, memory, nativeMessaging, hostAccess, uploadProtection, { updateAvailable, updateStatus }] = await Promise.all([
    queryAllTabs(false),
    getMemorySnapshot(config, now),
    hasNativeMessagingPermission(),
    hasHostAccessPermission(),
    hasUploadProtectionPermission(),
    getUpdateStatus(config.checkForUpdates),
  ]);

  if (!includeTabs) {
    let loadedCount = 0;
    let discardedCount = 0;
    for (const tab of tabs) {
      if (tab.discarded) discardedCount++;
      else loadedCount++;
    }
    await updateActionBadge(
      memory,
      loadedCount,
      online,
      {
        idleRatio: config.idleEvictionPercent / 100,
        sizeRatio: config.sizeEvictionPercent / 100,
      },
      updateAvailable,
    );
    return {
      config,
      memory,
      memoryBreakdown: null,
      online,
      loadedCount,
      discardedCount,
      protectedCount: 0,
      openTabs: [],
      recoverableSnapshot: null,
      updateAvailable,
      updateStatus,
      permissions: { nativeMessaging, hostAccess, uploadProtection },
    };
  }

  const [windows, initialActivity, snapshots, uploadingTabIds] = await Promise.all([
    chrome.windows.getAll().catch(() => [] as chrome.windows.Window[]),
    loadActivityState({ includeUrlHistory: false }),
    loadSnapshots(),
    config.protectActiveUploads ? getUploadingTabIds(now) : Promise.resolve(new Set<number>()),
  ]);
  const hasUntrackedTab = tabs.some((t) => !t.active && !(String(t.id) in initialActivity.byTabId));
  const activity = hasUntrackedTab ? await loadActivityState({ includeUrlHistory: true }) : initialActivity;

  const windowById = new Map<number, chrome.windows.Window>();
  for (const win of windows) {
    if (typeof win.id === "number") {
      windowById.set(win.id, win);
    }
  }

  const loadedSummaries = tabs.filter((t) => !t.discarded);
  let weights =
    hostAccess && config.weightedEviction && !memory?.renderers
      ? await sampleTabWeights(loadedSummaries, now, config.protectUnsavedForms)
      : hostAccess
        ? await sampleTabFormsOnly(loadedSummaries, now, config.protectUnsavedForms)
        : config.weightedEviction && !memory?.renderers
          ? await loadCachedWeights(now)
          : new Map<number, TabWeightSample>();
  let processMemory = new Map<number, TabProcessMemory>();
  const matchedNormalProcessIds = new Set<string>();
  let incognitoMemory: IncognitoProcessMemory | undefined;
  let incognitoAccess = false;
  if (memory?.renderers) {
    const protectedIds = new Set(
      tabs.filter((t) => isTabProtected(t, config, weights.get(t.id), uploadingTabIds.has(t.id))).map((t) => t.id),
    );
    processMemory = await measureTabProcessMemory(tabs, memory.renderers, protectedIds, matchedNormalProcessIds);
    if (processMemory.size > 0) {
      weights = mergeProcessMemorySamples(weights, processMemory, now);
    }
  }
  if (memory?.source === "native_host" && memory.breakdown) {
    incognitoAccess =
      typeof chrome.extension?.isAllowedIncognitoAccess === "function"
        ? await chrome.extension.isAllowedIncognitoAccess().catch(() => false)
        : false;
    if (incognitoAccess) {
      const rawTabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
      const incognitoRefs = rawTabs
        .filter((t): t is chrome.tabs.Tab & { id: number } => Boolean(t.incognito) && typeof t.id === "number")
        .map((t) => ({ id: t.id, discarded: Boolean(t.discarded) }));
      incognitoMemory = await measureIncognitoProcessMemory(incognitoRefs, memory.renderers, matchedNormalProcessIds);
    }
  }

  let loadedCount = 0;
  let discardedCount = 0;
  let protectedCount = 0;
  const openTabs: OpenTabInfo[] = [];
  const fallbackWeightById = new Map<number, number>();

  for (const tab of tabs) {
    const sample = weights.get(tab.id);
    const win = windowById.get(tab.windowId);
    const isPwa = win?.type === "app";
    const isFocusedActive = tab.active && win?.focused === true;
    const hasActiveUpload = config.protectActiveUploads && uploadingTabIds.has(tab.id);
    const actions = computeOpenTabActions(tab, config, sample, isFocusedActive, hasActiveUpload);

    if (actions.protectedReason !== null) {
      protectedCount++;
    }
    if (tab.discarded) {
      discardedCount++;
    } else {
      loadedCount++;
    }

    const lastActiveAt = getTabLastActiveAt(activity, tab, now);
    const idleMinutes = Math.max(0, Math.round((now - lastActiveAt) / 60_000));
    const hasProcessBytes = Boolean(sample?.processMemoryBytes && sample.processMemoryBytes > 0);
    const hasJsHeapBytes = Boolean(sample && sample.jsHeapBytes > 0);
    const memoryBytes = hasProcessBytes
      ? sample!.processMemoryBytes!
      : hasJsHeapBytes
        ? sample!.jsHeapBytes
        : null;
    const memorySource = hasProcessBytes ? "process" : hasJsHeapBytes ? "js_heap" : null;
    if (sample) {
      fallbackWeightById.set(tab.id, computeFallbackWeightBytes(sample));
    }

    openTabs.push({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      discarded: tab.discarded,
      kept: Boolean(tab.kept),
      idleMinutes,
      protectedReason: actions.protectedReason,
      weightMultiplier: sample?.weightMultiplier ?? 1.0,
      memoryBytes,
      memorySource,
      ...(hasProcessBytes ? {
        sharedProcessTabs: sample!.sharedProcessTabs,
        sharedProcessTotalBytes: sample!.sharedProcessTotalBytes,
      } : {}),
      jsHeapBytes: sample ? sample.jsHeapBytes : null,
      hasUnsavedForm: Boolean(sample?.hasUnsavedForm),
      hasActiveUpload,
      isPwa,
      canKeep: actions.canKeep,
      canSleep: actions.canSleep,
      canClose: actions.canClose,
    });
  }

  openTabs.sort((a, b) => {
    if (a.discarded !== b.discarded) return a.discarded ? 1 : -1;
    if (!a.discarded) {
      const aHasProcess = a.memorySource === "process";
      const bHasProcess = b.memorySource === "process";
      if (aHasProcess !== bHasProcess) return aHasProcess ? -1 : 1;
      if (aHasProcess && bHasProcess) {
        const memDiff = (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0);
        if (memDiff !== 0) return memDiff;
      } else {
        const aWeight = fallbackWeightById.get(a.id) ?? -1;
        const bWeight = fallbackWeightById.get(b.id) ?? -1;
        if (aWeight !== bWeight) return bWeight - aWeight;
      }
    }
    // Shortest idle first so tabs that just left active appear at the top.
    return a.idleMinutes - b.idleMinutes;
  });

  await updateActionBadge(
    memory,
    loadedCount,
    online,
    {
      idleRatio: config.idleEvictionPercent / 100,
      sizeRatio: config.sizeEvictionPercent / 100,
    },
    updateAvailable,
  );

  const memoryBreakdown =
    memory?.source === "native_host" && memory.breakdown
      ? computeChromeMemoryBreakdown(memory.breakdown, processMemory, loadedCount, {
          renderers: memory.renderers,
          matchedNormalProcessIds,
          incognito: incognitoMemory,
          incognitoAccess,
        })
      : null;

  return {
    config,
    memory,
    memoryBreakdown,
    online,
    loadedCount,
    discardedCount,
    protectedCount,
    openTabs,
    recoverableSnapshot: await findRecoverableSnapshot(tabs, snapshots, now),
    updateAvailable,
    updateStatus,
    permissions: { nativeMessaging, hostAccess, uploadProtection },
  };
}

function pageAccessChanged(change: chrome.permissions.Permissions) {
  const tasks: Promise<unknown>[] = [];
  if (change.permissions?.includes("scripting") || change.origins?.length) tasks.push(reconcileFormObserver(true));
  if (change.permissions?.includes("webRequest") || change.origins?.length) tasks.push(reconcileUploadObserver());
  if (tasks.length > 0) return Promise.all(tasks);
}

chrome.permissions.onAdded.addListener(pageAccessChanged);
chrome.permissions.onRemoved.addListener(pageAccessChanged);
chrome.storage.onChanged.addListener((changes, area) => {
  const entry = changes[CONFIG_STORAGE_KEY];
  if (area !== "local" || !entry) return;
  const tasks: Promise<unknown>[] = [];
  const beforeForms = entry.oldValue?.protectUnsavedForms ?? DEFAULT_CONFIG.protectUnsavedForms;
  const afterForms = entry.newValue?.protectUnsavedForms ?? DEFAULT_CONFIG.protectUnsavedForms;
  if (beforeForms !== afterForms) tasks.push(reconcileFormObserver(true));
  const beforeUploads = entry.oldValue?.protectActiveUploads ?? DEFAULT_CONFIG.protectActiveUploads;
  const afterUploads = entry.newValue?.protectActiveUploads ?? DEFAULT_CONFIG.protectActiveUploads;
  if (beforeUploads !== afterUploads) tasks.push(reconcileUploadObserver());
  if (tasks.length > 0) return Promise.all(tasks);
});

chrome.runtime.onInstalled.addListener(async (details) => {
  const isFreshInstall = details?.reason === "install";
  if (isFreshInstall) {
    await chrome.storage.local.set({ [SETUP_PENDING_KEY]: true });
  }
  await Promise.all([
    ensureAlarm(),
    reconcileFormObserver(await hasHostAccessPermission()),
    reconcileUploadObserver(),
  ]);
  const tabs = await queryAllTabs();
  const activity = reconcileActivityOnStartup(await loadActivityState(), tabs, Date.now());
  await saveActivityState(activity);
  await markStartupReconciled();
  if (isFreshInstall) {
    await chrome.runtime.openOptionsPage();
  }
  void maybeCheckForUpdate().then(() => refreshActionBadge()).catch(() => {});
});

chrome.runtime.onStartup.addListener(async () => {
  await clearKeptTabIds();
  const config = await loadConfig();
  if (config.startupSweep) {
    await startStartupWindow(Date.now());
    await runSweep("startup");
  } else {
    await clearStartupWindow();
    const tabs = await queryAllTabs();
    const activity = reconcileActivityOnStartup(await loadActivityState(), tabs, Date.now());
    await saveActivityState(activity);
  }
  await markStartupReconciled();
  await Promise.all([ensureAlarm(), reconcileFormObserver(), reconcileUploadObserver()]);
  void runPeriodicSync(true);
  void maybeCheckForUpdate().then(() => refreshActionBadge()).catch(() => {});
});

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.incognito) return;
    markStartupTabTouched(tabId);
    const activeCacheUpdate = enqueueActivityUpdate(() => updateCachedActiveTab(windowId, tabId));
    const url = tab.url ?? tab.pendingUrl;
    await activeCacheUpdate;
    await enqueueActivityUpdate(async () => {
      const loaded = await loadActivityState({ includeUrlHistory: false });
      await saveActivityState(recordTabVisit(loaded, tabId, url, Date.now(), windowId), loaded);
    });
    await maybeRunEventSweep();
  } catch {
    // Tab closed before lookup.
  }
});

chrome.tabs.onCreated.addListener(async (tab) => {
  registerUploadTab(tab);
  if (typeof tab.id !== "number" || tab.incognito || isRestoreInFlight()) return;
  const tabId = tab.id;
  const url = tab.url ?? tab.pendingUrl;
  const activeWindowId = tab.active ? tab.windowId : undefined;
  const userOpened = tab.active || typeof tab.openerTabId === "number";
  if (userOpened) {
    markStartupTabTouched(tabId);
  }
  const activeStartup = await getActiveStartupState();
  const inStartupFollowUp = !userOpened && activeStartup !== null;
  const preferHistory =
    !tab.active &&
    (Boolean(tab.discarded) || tab.status === "unloaded" || !(await isStartupReconciled()) || inStartupFollowUp);
  await enqueueActivityUpdate(async () => {
    const [activity, keptIds] = await Promise.all([
      loadActivityState({ includeUrlHistory: preferHistory }),
      loadKeptTabIds(),
    ]);
    const state = recordTabVisit(activity, tabId, url, Date.now(), activeWindowId, preferHistory);
    await saveActivityState(state, activity);
    const summary = toTabSummary(tab, keptIds);
    if (summary) await cacheWindowTabs([summary], true);
  });
  if (inStartupFollowUp && !tab.discarded && tab.status !== "unloaded") {
    scheduleStartupFollowUp();
  }
  await maybeRunEventSweep();
});

chrome.tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
  replaceStartupTouchedTabId(removedTabId, addedTabId);
  void migrateTabUploads(removedTabId, addedTabId);
  void enqueueActivityUpdate(async () => {
    const state = await loadActivityState({ includeUrlHistory: false });
    const replaced = replaceTrackedTab(state, removedTabId, addedTabId);
    if (replaced !== state) await saveActivityState(replaced, state);
    await replaceKeptTabId(removedTabId, addedTabId);
  });
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (tab.incognito) return;
  if (changeInfo.url) {
    startupFailedCompleteTabIds.delete(tabId);
  }
  if (changeInfo.url || changeInfo.groupId !== undefined || changeInfo.pinned !== undefined) {
    await enqueueActivityUpdate(async () => {
      const summary = toTabSummary(tab, await loadKeptTabIds());
      if (summary) await cacheWindowTabs([summary]);
    });
  }
  if (changeInfo.url && !isInternalUrl(changeInfo.url)) {
    if (tab.active) {
      const nextUrl = changeInfo.url;
      await enqueueActivityUpdate(async () => {
        const loaded = await loadActivityState({ includeUrlHistory: false });
        await saveActivityState(recordTabVisit(loaded, tabId, nextUrl, Date.now(), tab.windowId), loaded);
      });
    }
  }
  if (
    !tab.active &&
    !tab.discarded &&
    tab.status !== "unloaded" &&
    (changeInfo.status === "complete" || (typeof changeInfo.url === "string" && !isInternalUrl(changeInfo.url)))
  ) {
    const activeStartup = await getActiveStartupState();
    if (activeStartup && !isStartupTabTouched(tabId) && !startupFailedCompleteTabIds.has(tabId)) {
      scheduleStartupFollowUp();
    }
  }
});

chrome.tabGroups.onUpdated.addListener((group) => enqueueActivityUpdate(() => updateCachedTabGroup(group)));

chrome.windows.onBoundsChanged.addListener((win) => enqueueActivityUpdate(() => updateCachedWindowBounds(win)));

chrome.tabs.onMoved.addListener((tabId, { windowId, fromIndex, toIndex }) =>
  enqueueActivityUpdate(() => updateCachedTabMoved(tabId, windowId, fromIndex, toIndex)),
);

chrome.tabs.onDetached.addListener((tabId, info) =>
  enqueueActivityUpdate(() => forgetWindowTab(info.oldWindowId, tabId, info.oldPosition)),
);
chrome.tabs.onAttached.addListener((tabId) =>
  enqueueActivityUpdate(async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    const summary = toTabSummary(tab, await loadKeptTabIds());
    if (summary) await cacheWindowTabs([summary], true);
  }),
);

chrome.tabs.onRemoved.addListener(async (tabId, info) => {
  preStartupTouchedTabIds.delete(tabId);
  startupFailedCompleteTabIds.delete(tabId);
  void forgetTabUploads(tabId);
  await enqueueActivityUpdate(async () => {
    if (!info.isWindowClosing) await forgetWindowTab(info.windowId, tabId);
    const loaded = await loadActivityState();
    const state = removeTrackedTab(loaded, tabId);
    if (state !== loaded) await saveActivityState(state, loaded);
    await removeKeptTabId(tabId);
  });
});

if (chrome.windows?.onRemoved) {
  chrome.windows.onRemoved.addListener(async (windowId) => {
    const closed = await enqueueActivityUpdate(() => popClosedWindow(windowId));
    if (!closed || closed.tabs.length < 2 || isRestoreInFlight()) return;
    try {
      const config = await loadConfig();
      if (!config.enableSessionSnapshots || !(await isFolderSyncOptedIn())) return;
      const activity = await loadActivityState();
      await captureSessionSnapshot(closed.tabs, {
        closedWindow: closed.window,
        groups: closed.groups,
        force: true,
        trigger: "window_closed",
        label: "Closed window",
        activity,
      });
    } catch {
      // Best-effort recovery point on window close.
    }
  });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === SWEEP_ALARM) {
    await runSweep("sweep");
  } else if (alarm.name === UPDATE_ALARM) {
    await maybeCheckForUpdate(true);
    await refreshActionBadge();
  }
});

const TRUSTED_UI_PATHS = new Set(["/popup.html", "/sidepanel.html", "/options.html"]);

function isTrustedUiSender(sender: chrome.runtime.MessageSender): boolean {
  const extId = chrome.runtime?.id;
  if (!extId || sender.id !== extId) return false;
  const expectedOrigin = `chrome-extension://${extId}`;
  if (sender.origin !== expectedOrigin) return false;
  if (sender.frameId !== undefined && sender.frameId !== 0) return false;
  if (typeof sender.url !== "string") return false;
  try {
    const parsed = new URL(sender.url);
    return (
      parsed.protocol === "chrome-extension:" &&
      parsed.hostname === extId &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      TRUSTED_UI_PATHS.has(parsed.pathname)
    );
  } catch {
    return false;
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

chrome.runtime.onMessage.addListener((message: BackgroundMessage | string, sender, sendResponse) => {
  if (message === "tabcurb-form-access") {
    if (!chrome.runtime?.id || sender.id !== chrome.runtime.id) return false;
    if (sender.tab?.incognito) {
      sendResponse(false);
      return false;
    }
    void Promise.all([loadConfig(), hasHostAccessPermission(), privateStorage])
      .then(([config, access]) => sendResponse(config.protectUnsavedForms && access))
      .catch(() => sendResponse(false));
    return true;
  }
  if (!isPlainRecord(message) || typeof message.type !== "string") return false;
  if (!isTrustedUiSender(sender)) return false;
  void handleMessage(message as unknown as BackgroundMessage)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  return true;
});

async function saveVersionedConfig(changes: Partial<TabCurbConfig>) {
  const next = await saveConfig(changes);
  const identity = await loadDeviceIdentity();
  const previous = await getLocalConfigVersion();
  await setLocalConfigVersion({ updatedAt: Math.max(Date.now(), previous.updatedAt + 1), deviceId: identity.deviceId });
  return next;
}

async function handleMessage(message: BackgroundMessage): Promise<unknown> {
  switch (message.type) {
    case "get_status":
      return buildStatus(message.includeTabs !== false);
    case "discard_tab":
      if (!isPositiveInt(message.tabId)) return { ok: false, error: "Invalid tabId." };
      if (message.confirmedUrl !== undefined && !isNonEmptyString(message.confirmedUrl)) {
        return { ok: false, error: "Invalid confirmation URL." };
      }
      return discardTabSafely(message.tabId, await loadConfig(), "manual", { confirmedUrl: message.confirmedUrl });
    case "set_keep_tab": {
      if (!isPositiveInt(message.tabId) || typeof message.kept !== "boolean") return { ok: false, error: "Invalid Keep request." };
      return enqueueActivityUpdate(async () => {
        if (!(await setKeptTab(message.tabId, message.kept))) return { ok: false };
        await updateCachedTabKept(message.tabId, message.kept);
        return { ok: true, kept: message.kept };
      });
    }
    case "close_tab": {
      if (!isPositiveInt(message.tabId)) return { ok: false, error: "Invalid tabId." };
      try {
        const [raw, keptIds] = await Promise.all([chrome.tabs.get(message.tabId), loadKeptTabIds()]);
        if (raw.incognito || raw.pinned || keptIds.has(message.tabId)) {
          return { ok: false };
        }
        await chrome.tabs.remove(message.tabId);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    }
    case "sleep_others":
      if (!isPositiveInt(message.windowId)) return { ok: false, error: "Invalid windowId." };
      return sleepOthers(message.windowId);
    case "protect_site": {
      if (!isPositiveInt(message.tabId) || !isNonEmptyString(message.host)) return { ok: false, error: "Invalid site." };
      const saved = await enqueueConfigMutation(async () => {
        const tab = await chrome.tabs.get(message.tabId);
        if (tab.incognito || !tab.active || siteHost(tab.url) !== message.host) return false;
        const { allowlist } = await loadConfig();
        if (!allowlist.includes(message.host)) await saveVersionedConfig({ allowlist: [...allowlist, message.host] });
        return true;
      });
      if (!saved) return { ok: false, error: "The active site changed. Try again." };
      if (await isFolderSyncOptedIn()) void syncConfig().catch(() => {});
      return { ok: true };
    }
    case "dismiss_update": {
      if (!isNonEmptyString(message.version)) return { ok: false, error: "Invalid version." };
      await dismissUpdateVersion(message.version);
      await refreshActionBadge();
      return { ok: true };
    }
    case "save_config": {
      if (!isPlainRecord(message.config)) return { ok: false, error: "Invalid config payload." };
      const previousConfig = await loadConfig();
      // Maintain identical lock order (configMutationQueue -> localSnapshotQueue) as pullConfigFromSync.
      const saved = await enqueueConfigMutation(async () => {
        const apply = () => saveVersionedConfig(message.config);
        return message.config.enableSessionSnapshots !== undefined
          ? runSerializedWithSnapshots(apply)
          : apply();
      });
      if (await isFolderSyncOptedIn()) void syncConfig().catch(() => {});
      if (saved.protectUnsavedForms !== previousConfig.protectUnsavedForms) {
        await reconcileFormObserver(true);
      }
      if (!saved.weightedEviction && previousConfig.weightedEviction) {
        await clearSampleCache();
      }
      if (saved.protectActiveUploads !== previousConfig.protectActiveUploads) {
        await reconcileUploadObserver();
      }
      if (saved.checkForUpdates && !previousConfig.checkForUpdates) {
        await maybeCheckForUpdate();
      }
      const changedKeys = Object.keys(message.config);
      if (changedKeys.length === 1 && changedKeys[0] === "checkForUpdates") {
        await refreshActionBadge(saved);
      } else {
        await runSweep("sweep");
      }
      return { ok: true, config: saved };
    }
    case "get_snapshots":
      return listAllSnapshots();
    case "get_snapshot_details": {
      if (!isNonEmptyString(message.id)) return { ok: false, error: "Invalid snapshot id." };
      const relPath = typeof message.relPath === "string" ? message.relPath : undefined;
      const snapshot = await getSnapshotDetails(message.id, relPath);
      return snapshot ? { ok: true, snapshot } : { ok: false, error: "Snapshot unavailable." };
    }
    case "capture_snapshot_now": {
      const label = typeof message.label === "string" ? message.label : undefined;
      const [tabs, activity] = await Promise.all([queryAllTabs(), loadActivityState()]);
      const snapshot = await captureSessionSnapshot(tabs, {
        force: true,
        trigger: "manual",
        label,
        activity,
      });
      return { ok: Boolean(snapshot), snapshot };
    }
    case "clear_snapshots": {
      await clearSnapshots();
      return { ok: true };
    }
    case "delete_snapshot": {
      if (!isNonEmptyString(message.id)) return { ok: false, error: "Invalid snapshot id." };
      const syncDir = message.syncDir === null || typeof message.syncDir === "string" ? message.syncDir : undefined;
      const ownerDeviceId = typeof message.ownerDeviceId === "string" ? message.ownerDeviceId : undefined;
      const ok = await deleteSnapshot(message.id, syncDir, ownerDeviceId);
      return { ok };
    }
    case "restore_snapshot": {
      if (!isNonEmptyString(message.id)) return { ok: false, error: "Invalid snapshot id." };
      const targetWindowId = isPositiveInt(message.targetWindowId) ? message.targetWindowId : undefined;
      const mode = message.mode === "windows" || message.mode === "current_window" ? message.mode : undefined;
      const relPath = typeof message.relPath === "string" ? message.relPath : undefined;
      const res = await restoreSessionSnapshot(message.id, { targetWindowId, mode, relPath });
      return { ok: true, ...res };
    }
    case "test_native_host":
      return pingNativeHost();
    case "uninstall_native_host":
      return uninstallNativeHost();
    case "get_sync_status":
      return getSyncStatus();
    case "get_synced_devices":
      return listSyncedDevices();
    case "remove_synced_device":
      if (!isNonEmptyString(message.targetDeviceId)) return { ok: false, error: "Invalid targetDeviceId." };
      return removeSyncedDevice(message.targetDeviceId);
    case "adopt_synced_device":
      if (!isNonEmptyString(message.targetDeviceId)) return { ok: false, error: "Invalid targetDeviceId." };
      return adoptDeviceHistory(message.targetDeviceId);
    case "detect_sync_folders":
      return detectSyncFolders();
    case "pick_sync_folder":
      return pickSyncFolder();
    case "set_sync_folder": {
      if (message.path !== null && typeof message.path !== "string") {
        return { ok: false, error: "Invalid sync folder path." };
      }
      const status = await setSyncFolder(message.path);
      if (status.ok && status.enabled) {
        await runPeriodicSync(true);
      }
      return status;
    }
    case "set_device_name": {
      if (typeof message.deviceName !== "string") return { ok: false, error: "Invalid deviceName." };
      const identity = await setDeviceName(message.deviceName);
      return { ok: true, ...identity };
    }
    case "sync_now": {
      const [tabs, activity] = await Promise.all([queryAllTabs(), loadActivityState()]);
      const config = await loadConfig();
      if (config.enableSessionSnapshots && (await isFolderSyncOptedIn())) {
        await captureSessionSnapshot(tabs, {
          force: false,
          activity,
          skipSync: true,
          intervalMinutes: config.snapshotIntervalMinutes,
        });
      }
      const res = await runPeriodicSync(true);
      const status = await getSyncStatus();
      return { ...res, ok: res.ok && status.hostConnected && status.enabled && status.writable, status };
    }
    default:
      return { ok: false, error: "Unknown message type." };
  }
}

bootstrapUploadObserver();
void ensureAlarm();
void maybeReopenOptions();
