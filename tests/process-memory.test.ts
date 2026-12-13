import { afterEach, describe, expect, test } from "bun:test";
import {
  attributeRendererMemory,
  computeChromeMemoryBreakdown,
  measureIncognitoProcessMemory,
  measureTabProcessMemory,
  mergeProcessMemorySamples,
  type FrameProcessInfo,
} from "../src/background/process-memory.ts";
import type { TabSummary, TabWeightSample } from "../src/shared/types.ts";

const MiB = 1024 * 1024;
const originalChrome = (globalThis as { chrome?: unknown }).chrome;

afterEach(() => {
  (globalThis as { chrome?: unknown }).chrome = originalChrome;
});

function makeTab(id: number, overrides: Partial<TabSummary> = {}): TabSummary {
  return {
    id,
    url: `https://site${id}.example.test/`,
    title: `Tab ${id}`,
    active: false,
    audible: false,
    pinned: false,
    discarded: false,
    windowId: 1,
    ...overrides,
  };
}

describe("attributeRendererMemory", () => {
  test("attributes sole-owner renderer memory in full and marks it reclaimable", () => {
    const tabs = [makeTab(1), makeTab(2)];
    const framesByTab = new Map<number, FrameProcessInfo[]>([
      [1, [{ frameId: 0, processId: 9, documentLifecycle: "active" }]],
      [2, [{ frameId: 0, processId: 10, documentLifecycle: "active" }]],
    ]);
    const renderers = { "9": 1400 * MiB, "10": 60 * MiB };

    const result = attributeRendererMemory(tabs, framesByTab, renderers, new Set());
    expect(result.get(1)).toEqual({
      processMemoryBytes: 1400 * MiB,
      reclaimableProcessBytes: 1400 * MiB,
      sharedProcessTabs: 1,
      sharedProcessTotalBytes: 1400 * MiB,
      pinnedByProtectedPeer: false,
    });
    expect(result.get(2)).toEqual({
      processMemoryBytes: 60 * MiB,
      reclaimableProcessBytes: 60 * MiB,
      sharedProcessTabs: 1,
      sharedProcessTotalBytes: 60 * MiB,
      pinnedByProtectedPeer: false,
    });
  });

  test("splits a shared main-frame renderer equally and flags tabs pinned by a protected peer", () => {
    const tabs = [makeTab(1, { active: true }), makeTab(2), makeTab(3), makeTab(4)];
    const framesByTab = new Map<number, FrameProcessInfo[]>([
      // Tabs 1 (protected) and 2 (unprotected) share renderer 12 (600 MiB).
      [1, [{ frameId: 0, processId: 12, documentLifecycle: "active" }]],
      [2, [{ frameId: 0, processId: 12, documentLifecycle: "active" }]],
      // Tabs 3 and 4 (both unprotected) share renderer 20 (900 MiB).
      [3, [{ frameId: 0, processId: 20, documentLifecycle: "active" }]],
      [4, [{ frameId: 0, processId: 20, documentLifecycle: "active" }]],
    ]);
    const renderers = { "12": 600 * MiB, "20": 900 * MiB };

    const result = attributeRendererMemory(tabs, framesByTab, renderers, new Set([1]));

    // Protected tab 1 itself is not pinned by another protected peer.
    expect(result.get(1)).toEqual({
      processMemoryBytes: 300 * MiB,
      reclaimableProcessBytes: 300 * MiB,
      sharedProcessTabs: 2,
      sharedProcessTotalBytes: 600 * MiB,
      pinnedByProtectedPeer: false,
    });
    // Unprotected tab 2 cannot terminate renderer 12 while protected tab 1 holds it.
    expect(result.get(2)).toEqual({
      processMemoryBytes: 300 * MiB,
      reclaimableProcessBytes: 0,
      sharedProcessTabs: 2,
      sharedProcessTotalBytes: 600 * MiB,
      pinnedByProtectedPeer: true,
    });
    // Both tabs 3 and 4 are unprotected, so discarding them reclaims renderer 20.
    expect(result.get(3)).toEqual({
      processMemoryBytes: 450 * MiB,
      reclaimableProcessBytes: 450 * MiB,
      sharedProcessTabs: 2,
      sharedProcessTotalBytes: 900 * MiB,
      pinnedByProtectedPeer: false,
    });
    expect(result.get(4)).toEqual({
      processMemoryBytes: 450 * MiB,
      reclaimableProcessBytes: 450 * MiB,
      sharedProcessTabs: 2,
      sharedProcessTotalBytes: 900 * MiB,
      pinnedByProtectedPeer: false,
    });
  });

  test("gives top-frame owner full credit over another tab's cross-origin iframe, while attributing isolated OOPIFs to embedding tabs", () => {
    const tabs = [makeTab(1), makeTab(2), makeTab(3)];
    const framesByTab = new Map<number, FrameProcessInfo[]>([
      // Tab 1 is the top-level owner of renderer 9 (300 MiB).
      [1, [{ frameId: 0, processId: 9, documentLifecycle: "active" }]],
      // Tab 2 owns renderer 10 (40 MiB), embeds an iframe in renderer 9 (owned by Tab 1),
      // and embeds an isolated OOPIF in renderer 11 (200 MiB) shared with Tab 3.
      [2, [
        { frameId: 0, processId: 10, documentLifecycle: "active" },
        { frameId: 5, processId: 9, documentLifecycle: "active" },
        { frameId: 6, processId: 11, documentLifecycle: "active" },
      ]],
      // Tab 3 owns renderer 12 (50 MiB) and also embeds an iframe in isolated OOPIF renderer 11.
      [3, [
        { frameId: 0, processId: 12, documentLifecycle: "active" },
        { frameId: 7, processId: 11, documentLifecycle: "active" },
      ]],
    ]);
    const renderers = { "9": 300 * MiB, "10": 40 * MiB, "11": 200 * MiB, "12": 50 * MiB };

    const result = attributeRendererMemory(tabs, framesByTab, renderers, new Set([2]));

    // Tab 1 keeps all 300 MiB of renderer 9 and is not blocked by Tab 2's subframe.
    expect(result.get(1)).toEqual({
      processMemoryBytes: 300 * MiB,
      reclaimableProcessBytes: 300 * MiB,
      sharedProcessTabs: 1,
      sharedProcessTotalBytes: 300 * MiB,
      pinnedByProtectedPeer: false,
    });
    // Tab 2 gets its own 40 MiB + half (100 MiB) of isolated OOPIF 11, and zero from renderer 9.
    expect(result.get(2)).toEqual({
      processMemoryBytes: 140 * MiB,
      reclaimableProcessBytes: 140 * MiB,
      sharedProcessTabs: 1,
      sharedProcessTotalBytes: 40 * MiB,
      pinnedByProtectedPeer: false,
    });
    // Tab 3 gets its own 50 MiB (reclaimable) + 100 MiB from OOPIF 11 (pinned by protected Tab 2).
    expect(result.get(3)).toEqual({
      processMemoryBytes: 150 * MiB,
      reclaimableProcessBytes: 50 * MiB,
      sharedProcessTabs: 1,
      sharedProcessTotalBytes: 50 * MiB,
      pinnedByProtectedPeer: false,
    });
  });

  test("counts BFCache renderers only when no active frame owns them and ignores pending_deletion and discarded tabs", () => {
    const tabs = [makeTab(1), makeTab(2, { discarded: true })];
    const framesByTab = new Map<number, FrameProcessInfo[]>([
      [1, [
        { frameId: 0, processId: 15, documentLifecycle: "active" },
        { frameId: 0, processId: 16, documentLifecycle: "cached" },
        { frameId: 0, processId: 17, documentLifecycle: "pending_deletion" },
        { frameId: 0, processId: -1, documentLifecycle: "active" },
      ]],
      [2, [{ frameId: 0, processId: 18, documentLifecycle: "active" }]],
    ]);
    const renderers = { "15": 80 * MiB, "16": 120 * MiB, "17": 500 * MiB, "18": 90 * MiB };

    const result = attributeRendererMemory(tabs, framesByTab, renderers, new Set());
    expect(result.get(1)?.processMemoryBytes).toBe(200 * MiB);
    expect(result.get(1)?.reclaimableProcessBytes).toBe(200 * MiB);
    expect(result.has(2)).toBe(false);
  });
});

describe("measureTabProcessMemory and mergeProcessMemorySamples", () => {
  test("queries chrome.webNavigation.getAllFrames for loaded tabs and tolerates per-tab failures", async () => {
    const tabs = [makeTab(1), makeTab(2), makeTab(3, { discarded: true })];
    const queried: number[] = [];
    (globalThis as { chrome?: unknown }).chrome = {
      webNavigation: {
        getAllFrames: async ({ tabId }: { tabId: number }) => {
          queried.push(tabId);
          if (tabId === 2) throw new Error("Tab closed");
          return [{ frameId: 0, processId: 7, documentLifecycle: "active" }];
        },
      },
    };

    const result = await measureTabProcessMemory(tabs, { "7": 250 * MiB }, new Set());
    expect(queried).toEqual([1, 2]);
    expect(result.get(1)?.processMemoryBytes).toBe(250 * MiB);
    expect(result.has(2)).toBe(false);
    expect(result.has(3)).toBe(false);
  });

  test("merges OS process memory onto existing JS/protection samples without dropping form or visibility flags", () => {
    const base = new Map<number, TabWeightSample>([
      [1, {
        jsHeapBytes: 40 * MiB,
        domNodes: 1000,
        mediaNodes: 2,
        weightMultiplier: 2.1,
        hasUnsavedForm: true,
        isVisible: true,
        hasPictureInPicture: false,
        sampledAt: 1000,
      }],
    ]);
    const processMap = new Map([
      [1, {
        processMemoryBytes: 800 * MiB,
        reclaimableProcessBytes: 800 * MiB,
        sharedProcessTabs: 1,
        sharedProcessTotalBytes: 800 * MiB,
        pinnedByProtectedPeer: false,
      }],
      [2, {
        processMemoryBytes: 300 * MiB,
        reclaimableProcessBytes: 0,
        sharedProcessTabs: 2,
        sharedProcessTotalBytes: 600 * MiB,
        pinnedByProtectedPeer: true,
      }],
    ]);

    const merged = mergeProcessMemorySamples(base, processMap, 2000);
    expect(merged.get(1)).toEqual({
      jsHeapBytes: 40 * MiB,
      domNodes: 1000,
      mediaNodes: 2,
      weightMultiplier: 2.1,
      hasUnsavedForm: true,
      isVisible: true,
      hasPictureInPicture: false,
      sampledAt: 1000,
      processMemoryBytes: 800 * MiB,
      reclaimableProcessBytes: 800 * MiB,
      sharedProcessTabs: 1,
      sharedProcessTotalBytes: 800 * MiB,
      pinnedByProtectedPeer: false,
    });
    expect(merged.get(2)).toEqual({
      jsHeapBytes: 0,
      domNodes: 0,
      mediaNodes: 0,
      weightMultiplier: 1,
      sampledAt: 2000,
      processMemoryBytes: 300 * MiB,
      reclaimableProcessBytes: 0,
      sharedProcessTabs: 2,
      sharedProcessTotalBytes: 600 * MiB,
      pinnedByProtectedPeer: true,
    });
  });

  test("computeChromeMemoryBreakdown partitions renderers into open tabs, incognito, and other renderers with top sizes", () => {
    const raw = {
      browserBytes: 490 * MiB,
      browserCount: 1,
      gpuBytes: 410 * MiB,
      gpuCount: 1,
      extensionsBytes: 640 * MiB,
      extensionsCount: 7,
      extensionProcessBytes: [286 * MiB, 198 * MiB],
      extensionHelpers: [{ name: "1Password-BrowserSupport", bytes: 58 * MiB }],
      servicesBytes: 220 * MiB,
      servicesCount: 5,
      networkServiceBytes: 110 * MiB,
      storageServiceBytes: 65 * MiB,
      audioServiceBytes: 45 * MiB,
      videoCaptureServiceBytes: 72 * MiB,
      renderersBytes: 1970 * MiB,
      renderersCount: 6,
      otherBytes: 30 * MiB,
      otherCount: 2,
    };
    const renderers = {
      "10": 700 * MiB,
      "11": 420 * MiB,
      "20": 500 * MiB,
      "21": 200 * MiB,
      "30": 95 * MiB,
      "31": 55 * MiB,
    };
    const procMap = new Map([
      [1, { processMemoryBytes: 700 * MiB, reclaimableProcessBytes: 700 * MiB, sharedProcessTabs: 1, sharedProcessTotalBytes: 700 * MiB, pinnedByProtectedPeer: false }],
      [2, { processMemoryBytes: 420 * MiB, reclaimableProcessBytes: 420 * MiB, sharedProcessTabs: 1, sharedProcessTotalBytes: 420 * MiB, pinnedByProtectedPeer: false }],
    ]);
    const result = computeChromeMemoryBreakdown(raw, procMap, 2, {
      renderers,
      matchedNormalProcessIds: new Set(["10", "11"]),
      incognito: {
        bytes: 700 * MiB,
        loadedTabs: 2,
        totalTabs: 3,
        matchedProcessIds: new Set(["20", "21"]),
      },
      incognitoAccess: true,
    });
    expect(result).toEqual({
      tabsBytes: 1120 * MiB,
      tabsCount: 2,
      incognitoBytes: 700 * MiB,
      incognitoLoadedCount: 2,
      incognitoTotalCount: 3,
      incognitoAccess: true,
      extensionsBytes: 640 * MiB,
      extensionsCount: 7,
      extensionProcessBytes: [286 * MiB, 198 * MiB],
      extensionHelpers: [{ name: "1Password-BrowserSupport", bytes: 58 * MiB }],
      browserBytes: 490 * MiB,
      browserCount: 1,
      gpuBytes: 410 * MiB,
      gpuCount: 1,
      servicesBytes: 220 * MiB,
      servicesCount: 5,
      networkServiceBytes: 110 * MiB,
      storageServiceBytes: 65 * MiB,
      audioServiceBytes: 45 * MiB,
      videoCaptureServiceBytes: 72 * MiB,
      otherBytes: 180 * MiB, // (1970 - 1120 - 700) unmatched renderers + 30 other helpers
      otherRenderersCount: 2,
      otherRendererProcessBytes: [95 * MiB, 55 * MiB],
    });

    const many = computeChromeMemoryBreakdown({ ...raw, renderersCount: 80, renderersBytes: 3240 * MiB },
      new Map(), 0, { renderers: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [i, (i + 1) * MiB])) });
    expect(many.otherRenderersCount).toBe(80);
    expect(many.otherRendererProcessBytes).toHaveLength(64);
    expect(many.otherRendererProcessBytes[0]).toBe(80 * MiB);

    // Windows PrivateUsage can occasionally exceed WorkingSet; tabsBytes and incognitoBytes must clamp so otherBytes never goes negative.
    const overAttributed = new Map([
      [1, { processMemoryBytes: 2100 * MiB, reclaimableProcessBytes: 2100 * MiB, sharedProcessTabs: 1, sharedProcessTotalBytes: 2100 * MiB, pinnedByProtectedPeer: false }],
    ]);
    const clamped = computeChromeMemoryBreakdown(raw, overAttributed, 1, {
      incognito: {
        bytes: 500 * MiB,
        loadedTabs: 1,
        totalTabs: 1,
        matchedProcessIds: new Set(["20"]),
      },
      incognitoAccess: true,
    });
    expect(clamped.tabsBytes).toBe(1970 * MiB);
    expect(clamped.incognitoBytes).toBe(0);
    expect(clamped.otherBytes).toBe(30 * MiB);
  });

  test("measureIncognitoProcessMemory attributes unique incognito renderer bytes without overlapping normal renderers", async () => {
    const queried: number[] = [];
    (globalThis as { chrome?: unknown }).chrome = {
      webNavigation: {
        getAllFrames: async ({ tabId }: { tabId: number }) => {
          queried.push(tabId);
          if (tabId === 100) {
            return [
              { frameId: 0, processId: 20, documentLifecycle: "active" },
              { frameId: 1, processId: 21, documentLifecycle: "active" },
              { frameId: 2, processId: 10, documentLifecycle: "active" }, // excluded normal pid
              { frameId: 3, processId: 22, documentLifecycle: "pending_deletion" },
            ];
          }
          if (tabId === 101) {
            // Shares renderer 20 with tab 100; must only be counted once.
            return [{ frameId: 0, processId: 20, documentLifecycle: "active" }];
          }
          return [];
        },
      },
    };

    const res = await measureIncognitoProcessMemory(
      [
        { id: 100, discarded: false },
        { id: 101, discarded: false },
        { id: 102, discarded: true },
      ],
      { "10": 100 * MiB, "20": 520 * MiB, "21": 50 * MiB, "22": 99 * MiB },
      new Set(["10"]),
    );
    expect(queried).toEqual([100, 101]);
    expect(res.bytes).toBe(570 * MiB);
    expect(res.loadedTabs).toBe(2);
    expect(res.totalTabs).toBe(3);
    expect([...res.matchedProcessIds].sort()).toEqual(["20", "21"]);
  });
});
