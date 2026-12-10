import type {
  ChromeMemoryBreakdown,
  RawChromeMemoryBreakdown,
  TabSummary,
  TabWeightSample,
} from "../shared/types.ts";

export interface FrameProcessInfo {
  frameId: number;
  processId: number;
  documentLifecycle?: string;
}

export interface TabProcessMemory {
  processMemoryBytes: number;
  reclaimableProcessBytes: number;
  sharedProcessTabs: number;
  sharedProcessTotalBytes: number;
  pinnedByProtectedPeer: boolean;
}

export interface IncognitoProcessMemory {
  bytes: number;
  loadedTabs: number;
  totalTabs: number;
  matchedProcessIds: Set<string>;
}

export interface BreakdownComputationOptions {
  renderers?: Record<string, number>;
  matchedNormalProcessIds?: Set<string>;
  incognito?: IncognitoProcessMemory;
  incognitoAccess?: boolean;
}

/**
 * Attributes per-renderer OS memory (keyed by Chromium --renderer-client-id, which equals
 * webNavigation frame.processId) to open loaded tabs.
 *
 * Ownership tiers prevent a small cross-origin iframe from stealing memory credit from a
 * top-level tab in the same SiteInstance renderer:
 * 1. Active top-level frames (frameId === 0)
 * 2. Active subframes (isolated OOPIFs whose origin is not open as a top-level tab)
 * 3. Live BFCache / prerender frames held exclusively by a tab
 */
export function attributeRendererMemory(
  tabs: TabSummary[],
  framesByTab: Map<number, FrameProcessInfo[]>,
  renderers: Record<string, number>,
  protectedTabIds: Set<number>,
  matchedProcessIdsOut?: Set<string>,
): Map<number, TabProcessMemory> {
  const tier1 = new Map<string, Set<number>>();
  const tier2 = new Map<string, Set<number>>();
  const tier3 = new Map<string, Set<number>>();
  const mainProcessByTab = new Map<number, string>();
  const referencedPids = new Set<string>();

  const addRef = (bucket: Map<string, Set<number>>, pidKey: string, tabId: number) => {
    let set = bucket.get(pidKey);
    if (!set) {
      set = new Set();
      bucket.set(pidKey, set);
    }
    set.add(tabId);
    referencedPids.add(pidKey);
  };

  for (const tab of tabs) {
    if (tab.discarded) continue;
    const frames = framesByTab.get(tab.id);
    if (!frames) continue;
    for (const frame of frames) {
      if (!Number.isInteger(frame.processId) || frame.processId < 0) continue;
      if (frame.documentLifecycle === "pending_deletion") continue;
      const pidKey = String(frame.processId);
      const bytes = renderers[pidKey];
      if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) continue;

      const isActive = frame.documentLifecycle === undefined || frame.documentLifecycle === "active";
      if (isActive && frame.frameId === 0) {
        addRef(tier1, pidKey, tab.id);
        mainProcessByTab.set(tab.id, pidKey);
      } else if (isActive) {
        addRef(tier2, pidKey, tab.id);
      } else {
        addRef(tier3, pidKey, tab.id);
      }
    }
  }

  const ownersByPid = new Map<string, Set<number>>();
  const totals = new Map<number, { processMemoryBytes: number; reclaimableProcessBytes: number }>();

  for (const pidKey of referencedPids) {
    const bytes = renderers[pidKey]!;
    const t1 = tier1.get(pidKey);
    const t2 = tier2.get(pidKey);
    const t3 = tier3.get(pidKey);
    const owners = t1 && t1.size > 0 ? t1 : t2 && t2.size > 0 ? t2 : t3;
    if (!owners || owners.size === 0) continue;

    ownersByPid.set(pidKey, owners);
    matchedProcessIdsOut?.add(pidKey);
    const share = Math.round(bytes / owners.size);
    for (const tabId of owners) {
      let hasProtectedPeer = false;
      for (const otherId of owners) {
        if (otherId !== tabId && protectedTabIds.has(otherId)) {
          hasProtectedPeer = true;
          break;
        }
      }
      const entry = totals.get(tabId) ?? { processMemoryBytes: 0, reclaimableProcessBytes: 0 };
      entry.processMemoryBytes += share;
      if (!hasProtectedPeer) {
        entry.reclaimableProcessBytes += share;
      }
      totals.set(tabId, entry);
    }
  }

  const result = new Map<number, TabProcessMemory>();
  for (const [tabId, entry] of totals.entries()) {
    const mainPid = mainProcessByTab.get(tabId);
    const mainOwners = mainPid ? ownersByPid.get(mainPid) : undefined;
    let pinnedByProtectedPeer = false;
    if (mainOwners) {
      for (const otherId of mainOwners) {
        if (otherId !== tabId && protectedTabIds.has(otherId)) {
          pinnedByProtectedPeer = true;
          break;
        }
      }
    }
    result.set(tabId, {
      processMemoryBytes: entry.processMemoryBytes,
      reclaimableProcessBytes: entry.reclaimableProcessBytes,
      sharedProcessTabs: mainOwners ? mainOwners.size : 1,
      sharedProcessTotalBytes: mainPid ? renderers[mainPid]! : entry.processMemoryBytes,
      pinnedByProtectedPeer,
    });
  }
  return result;
}

export async function measureTabProcessMemory(
  tabs: TabSummary[],
  renderers: Record<string, number> | undefined,
  protectedTabIds: Set<number>,
  matchedProcessIdsOut?: Set<string>,
): Promise<Map<number, TabProcessMemory>> {
  if (!renderers || Object.keys(renderers).length === 0) return new Map();
  if (!chrome.webNavigation?.getAllFrames) return new Map();

  const framesByTab = new Map<number, FrameProcessInfo[]>();
  const loadedTabs = tabs.filter((tab) => !tab.discarded);
  await Promise.all(
    loadedTabs.map(async (tab) => {
      try {
        const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
        if (Array.isArray(frames) && frames.length > 0) {
          framesByTab.set(
            tab.id,
            frames.map((frame) => ({
              frameId: frame.frameId,
              processId: frame.processId,
              documentLifecycle: (frame as { documentLifecycle?: string }).documentLifecycle,
            })),
          );
        }
      } catch {
        // Tab may have closed or become unavailable concurrently.
      }
    }),
  );

  return attributeRendererMemory(tabs, framesByTab, renderers, protectedTabIds, matchedProcessIdsOut);
}

/**
 * Measures aggregate OS renderer memory for Incognito tabs using only numeric tab IDs and
 * frame processIds — never reading, returning, or persisting Incognito URLs or titles.
 */
export async function measureIncognitoProcessMemory(
  incognitoTabs: ReadonlyArray<{ id: number; discarded?: boolean }>,
  renderers: Record<string, number> | undefined,
  excludeProcessIds?: ReadonlySet<string>,
): Promise<IncognitoProcessMemory> {
  const loadedTabs = incognitoTabs.filter((tab) => !tab.discarded);
  const matchedProcessIds = new Set<string>();
  if (!renderers || Object.keys(renderers).length === 0 || !chrome.webNavigation?.getAllFrames) {
    return { bytes: 0, loadedTabs: loadedTabs.length, totalTabs: incognitoTabs.length, matchedProcessIds };
  }

  await Promise.all(
    loadedTabs.map(async (tab) => {
      try {
        const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
        if (!Array.isArray(frames)) return;
        for (const frame of frames) {
          if (!Number.isInteger(frame.processId) || frame.processId < 0) continue;
          const lifecycle = (frame as { documentLifecycle?: string }).documentLifecycle;
          if (lifecycle === "pending_deletion") continue;
          const pidKey = String(frame.processId);
          if (excludeProcessIds?.has(pidKey)) continue;
          const bytes = renderers[pidKey];
          if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) continue;
          matchedProcessIds.add(pidKey);
        }
      } catch {
        // Tab may have closed or become unavailable concurrently.
      }
    }),
  );

  let bytes = 0;
  for (const pidKey of matchedProcessIds) {
    bytes += renderers[pidKey] ?? 0;
  }
  return { bytes, loadedTabs: loadedTabs.length, totalTabs: incognitoTabs.length, matchedProcessIds };
}

export function mergeProcessMemorySamples(
  base: Map<number, TabWeightSample>,
  processMemory: Map<number, TabProcessMemory>,
  now = Date.now(),
): Map<number, TabWeightSample> {
  if (processMemory.size === 0) return base;
  const merged = new Map<number, TabWeightSample>(base);
  for (const [tabId, proc] of processMemory.entries()) {
    const existing = merged.get(tabId);
    if (existing) {
      merged.set(tabId, {
        ...existing,
        ...proc,
      });
    } else {
      merged.set(tabId, {
        jsHeapBytes: 0,
        domNodes: 0,
        mediaNodes: 0,
        weightMultiplier: 1,
        sampledAt: now,
        ...proc,
      });
    }
  }
  return merged;
}

/**
 * Splits Local Companion renderer totals into open tabs for this profile,
 * aggregate Incognito tabs (when allowed), and unmatched renderers
 * (other profiles, incognito when disallowed, DevTools, WebUI, or spare) plus helpers.
 */
export function computeChromeMemoryBreakdown(
  raw: RawChromeMemoryBreakdown,
  processMemory: Map<number, TabProcessMemory>,
  loadedTabCount: number,
  options: BreakdownComputationOptions = {},
): ChromeMemoryBreakdown {
  let attributedTabsBytes = 0;
  for (const proc of processMemory.values()) {
    if (Number.isFinite(proc.processMemoryBytes) && proc.processMemoryBytes > 0) {
      attributedTabsBytes += proc.processMemoryBytes;
    }
  }
  const tabsBytes = Math.min(raw.renderersBytes, attributedTabsBytes);
  const afterNormalRenderers = Math.max(0, raw.renderersBytes - tabsBytes);
  const rawIncognitoBytes = options.incognito?.bytes ?? 0;
  const incognitoBytes = Math.min(
    afterNormalRenderers,
    Number.isFinite(rawIncognitoBytes) && rawIncognitoBytes > 0 ? rawIncognitoBytes : 0,
  );
  const otherBytes = Math.max(0, afterNormalRenderers - incognitoBytes) + raw.otherBytes;

  const otherRendererProcessBytes: number[] = [];
  if (options.renderers) {
    const matchedNormal = options.matchedNormalProcessIds;
    const matchedIncognito = options.incognito?.matchedProcessIds;
    for (const [pidKey, bytes] of Object.entries(options.renderers)) {
      if (matchedNormal?.has(pidKey) || matchedIncognito?.has(pidKey)) continue;
      if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) {
        otherRendererProcessBytes.push(bytes);
      }
    }
    otherRendererProcessBytes.sort((a, b) => b - a);
    if (otherRendererProcessBytes.length > 64) {
      otherRendererProcessBytes.length = 64;
    }
  }

  return {
    tabsBytes,
    tabsCount: loadedTabCount,
    incognitoBytes,
    incognitoLoadedCount: options.incognito?.loadedTabs ?? 0,
    incognitoTotalCount: options.incognito?.totalTabs ?? 0,
    incognitoAccess: Boolean(options.incognitoAccess),
    extensionsBytes: raw.extensionsBytes,
    extensionsCount: raw.extensionsCount,
    extensionProcessBytes: raw.extensionProcessBytes ?? [],
    extensionHelpers: raw.extensionHelpers ?? [],
    browserBytes: raw.browserBytes,
    browserCount: raw.browserCount,
    gpuBytes: raw.gpuBytes,
    gpuCount: raw.gpuCount,
    servicesBytes: raw.servicesBytes,
    servicesCount: raw.servicesCount,
    networkServiceBytes: raw.networkServiceBytes,
    storageServiceBytes: raw.storageServiceBytes,
    audioServiceBytes: raw.audioServiceBytes,
    videoCaptureServiceBytes: raw.videoCaptureServiceBytes ?? 0,
    otherBytes,
    otherRenderersCount: otherRendererProcessBytes.length,
    otherRendererProcessBytes,
  };
}
