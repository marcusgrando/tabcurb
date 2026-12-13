import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright-core";

const extension = path.resolve(import.meta.dir, "../dist");
const context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});

try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const consoleErrors: string[] = [];
  const trackErrors = (page: import("playwright-core").Page) => {
    page.on("pageerror", (err) => consoleErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
  };
  const options = await context.newPage();
  trackErrors(options);
  await options.goto(new URL("options.html", worker.url()).href);
  await options.getByRole("link", { name: "Protections", exact: true }).click();
  assert.equal(new URL(options.url()).hash, "#protections");

  // First install opens Settings with the Quick setup card and inline companion install guide.
  await options.locator("#setup-card").waitFor({ state: "visible" });
  assert.equal(await options.locator("#setup-card .setup-step").count(), 3);
  assert.ok(await options.locator("#setup-native-guide").isVisible());
  const extensionId = new URL(worker.url()).host;
  const setupCmd = await options.locator("#setup-install-cmd").innerText();
  assert.ok(setupCmd.includes(extensionId), "Quick setup install command must include the live extension ID");
  assert.equal(setupCmd, await options.locator("#install-cmd").innerText());
  assert.ok(await options.locator("#btn-setup-copy-install").isVisible());
  assert.match(await options.locator("#setup-terminal-step").innerText(), /Terminal/i);
  await options.setViewportSize({ width: 320, height: 700 });
  assert.ok(await options.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await options.setViewportSize({ width: 1024, height: 720 });
  await options.locator("#btn-setup-dismiss").click();
  assert.ok(await options.locator("#setup-card").isHidden());

  // Without the Local Companion there is no Chrome budget: Settings shows the pressure thresholds instead.
  await options.locator("#memory-now").filter({ hasText: "free" }).waitFor();
  assert.ok(await options.locator("#budget-fields").isHidden());
  assert.match(await options.locator("#memory-now").innerText(), /drops to \d+ MB/);

  const startupSweep = options.locator("#startup-sweep");
  const startupBefore = await startupSweep.isChecked();
  await startupSweep.setChecked(!startupBefore);
  await options.locator("#memory-status.ok").waitFor();
  await options.locator("#allowlist").fill("docs.example.test");
  await options.locator("#allowlist").blur();
  await options.locator("#protections-status.ok").waitFor();
  await options.reload();
  await options.locator("#memory-now").filter({ hasText: "free" }).waitFor();
  assert.ok(await options.locator("#setup-card").isHidden(), "Dismissed setup card must stay hidden after reload");
  assert.equal(await startupSweep.isChecked(), !startupBefore);
  assert.equal(await options.locator("#allowlist").inputValue(), "docs.example.test");
  // Resetting allowlist saves immediately too.
  await options.locator('[data-reset="allowlist"]').click();
  await options.locator("#protections-status.ok").waitFor();
  await options.reload();
  await options.locator("#memory-now").filter({ hasText: "free" }).waitFor();
  assert.equal(await options.locator("#allowlist").inputValue(), "");

  await options.setViewportSize({ width: 320, height: 700 });
  assert.ok(await options.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  assert.ok(await options.locator("#snapshots-card").isVisible(), "Manual backups work before Folder Sync is configured");
  // Session recovery caps the initial list at 20 scrollable items with an expand button, and inspects tabs without overflow.
  await worker.evaluate(() => chrome.storage.local.set({
    "tabCurb.sessionSnapshots": Array.from({ length: 23 }, (_, i) => ({
      id: `ui-snap-${i + 1}`,
      complete: i !== 0,
      capturedAt: 1_700_000_000_000 - i * 60_000,
      tabCount: 2,
      windowCount: 2,
      trigger: i === 0 ? "manual" : "auto",
      label: i === 0 ? "Before upgrade" : undefined,
      deviceId: "dev-ui-1",
      deviceName: "Test-Mac",
      tabs: [
        { url: "https://docs.example.test/guide", title: "Release guide", pinned: true, kept: false, windowId: 1, index: 0 },
        { url: "https://status.example.test/board", title: "Status board", pinned: false, kept: true, windowId: 2, index: 0, groupId: 1, groupTitle: "Ops" },
      ],
    })),
  }));
  await options.setViewportSize({ width: 1024, height: 720 });
  await options.reload();
  await options.locator("#snapshot-list .snapshot-item").first().waitFor({ state: "visible" });
  assert.equal(await options.locator("#snapshot-list .snapshot-item").count(), 20);
  assert.match(await options.locator(".snapshot-item").first().innerText(), /partial/i);
  assert.doesNotMatch(await options.locator(".snapshot-item").nth(1).innerText(), /partial/i);
  const scrollMetrics = await options.locator("#snapshot-list .snapshot-scroll").evaluate(el => ({
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
  assert.ok(scrollMetrics.clientHeight <= 422 && scrollMetrics.scrollHeight > scrollMetrics.clientHeight, "Snapshot list should scroll within max-height");
  await options.locator("#snapshot-list").getByRole("button", { name: "Show 3 older snapshots", exact: true }).click();
  assert.equal(await options.locator("#snapshot-list .snapshot-item").count(), 23);
  await options.locator("#snapshot-list .snapshot-item").first().getByRole("button", { name: "Tabs", exact: true }).click();
  await options.locator(".snapshot-tabs-panel").first().waitFor({ state: "visible" });
  assert.match(await options.locator(".snapshot-tabs-panel").first().innerText(), /Release guide/);
  assert.match(await options.locator(".snapshot-tabs-panel").first().innerText(), /Status board/);
  await options.setViewportSize({ width: 320, height: 700 });
  assert.ok(await options.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await worker.evaluate(() => chrome.storage.local.remove("tabCurb.sessionSnapshots"));

  const longTitle = "Project notes for the November platform planning meeting with the application and infrastructure teams";
  await options.setViewportSize({ width: 1024, height: 720 });
  await worker.evaluate(() => chrome.action.openPopup());
  await options.waitForFunction(() => chrome.extension.getViews({ type: "popup" })[0]?.document.querySelector(".tab-item"));
  const toolbarWidth = await options.evaluate(() => {
    const popup = chrome.extension.getViews({ type: "popup" })[0]!;
    const width = popup.innerWidth;
    popup.close();
    return width;
  });
  assert.ok(toolbarWidth > 460 && toolbarWidth <= 800, "The toolbar popup itself should open wider");

  await context.route("https://work.example.test/**", route => {
    const id = new URL(route.request().url()).pathname.slice(1);
    const title = id === "0" ? longTitle : `Project notes ${id}`;
    return route.fulfill({ contentType: "text/html", body: `<title>${title}</title>` });
  });
  for (let i = 0; i < 9; i++) {
    const tab = await context.newPage();
    await tab.goto(`https://work.example.test/${i}`);
  }

  const popup = await context.newPage();
  trackErrors(popup);
  await popup.setViewportSize({ width: 800, height: 600 });
  await popup.goto(new URL("popup.html", worker.url()).href);
  await popup.locator(".tab-item").first().waitFor();
  assert.match(await popup.locator("#memory-badge").innerText(), /^(Normal|Moderate|Critical) · [\d.]+ GB free$/);
  assert.ok(await popup.locator(".bar-track").isHidden());
  assert.ok(await popup.locator("#btn-panel").isVisible());
  const search = popup.getByRole("combobox", { name: "Search open tabs" });
  await search.fill("no matching tab");
  assert.ok(await popup.locator(".empty").isVisible());

  await search.fill("work.example.test");
  assert.equal(await popup.getByRole("option").count(), 9);
  assert.equal(await popup.evaluate(() => document.body.offsetWidth), toolbarWidth);
  const loaded = popup.getByRole("group", { name: "Loaded", exact: true });
  const sleeping = popup.getByRole("group", { name: "Sleeping", exact: true });
  assert.equal(await loaded.getByRole("option").count(), 9);
  assert.equal(await sleeping.count(), 0);
  const title = loaded.getByText(longTitle, { exact: true });
  assert.equal(await title.getAttribute("title"), longTitle);
  assert.ok(await title.evaluate(el => {
    const height = el.getBoundingClientRect().height;
    const line = parseFloat(getComputedStyle(el).lineHeight);
    return height > line && height <= 2 * line + 1 && el.scrollWidth <= el.clientWidth;
  }), "Long titles should wrap within the space beside the actions");

  await loaded.getByRole("option", { name: /Project notes 3/ }).getByRole("button", { name: "Sleep", exact: true }).click();
  const sleeper = sleeping.getByRole("option", { name: /Project notes 3/ });
  await sleeper.waitFor();
  assert.equal(await loaded.getByRole("option").count(), 8);
  for (const colorScheme of ["light", "dark"] as const) {
    await popup.emulateMedia({ colorScheme });
    const awakeColor = await title.evaluate(el => getComputedStyle(el).color);
    const sleepColor = await sleeper.locator(".item-title").evaluate(el => getComputedStyle(el).color);
    assert.notEqual(sleepColor, awakeColor, `Sleeping titles should be distinct in ${colorScheme} mode`);
  }
  await search.fill("Project notes 3");
  assert.equal(await loaded.count(), 0);
  assert.equal(await sleeping.getByRole("option").count(), 1);
  await search.fill("work.example.test");
  await popup.evaluate(() => {
    (window as unknown as { rows: Element[] }).rows = [...document.querySelectorAll('[role="option"]')];
  });
  for (let i = 0; i < 8; i++) await search.press("ArrowDown");
  assert.ok(await popup.evaluate(() => {
    const rows = [...document.querySelectorAll('[role="option"]')];
    const before = (window as unknown as { rows: Element[] }).rows;
    return rows.length === before.length && rows.every((row, i) => row === before[i]);
  }), "Arrow navigation should move the selection without rebuilding rows");
  const selected = popup.getByRole("option", { selected: true });
  assert.equal(await selected.count(), 1);
  assert.equal(await popup.locator(".tab-item.selected").count(), 1);
  assert.equal(await selected.getAttribute("id"), await sleeper.getAttribute("id"));
  assert.equal(await selected.getAttribute("id"), await search.getAttribute("aria-activedescendant"));
  assert.ok(await selected.evaluate(row => {
    const list = row.closest('[role="listbox"]')!.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    return rect.top >= list.top - 1 && rect.bottom <= list.bottom + 1;
  }), "The selected tab must stay visible during keyboard navigation");

  await popup.setViewportSize({ width: 360, height: 600 });
  assert.ok(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  // Pressing Enter activates the selected tab and immediately closes the popup,
  // which can close the target before Playwright finishes the keyup round-trip.
  const popupClosed = popup.waitForEvent("close");
  await search.press("Enter").catch((err) => {
    if (!/Target page, context or browser has been closed/i.test(String(err))) throw err;
  });
  await popupClosed;
  await options.waitForFunction(async () => {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    return active?.url === "https://work.example.test/3" && !active.discarded;
  });

  const launcher = await context.newPage();
  await launcher.goto(new URL("popup.html", worker.url()).href);
  const launched = launcher.waitForEvent("close");
  await launcher.locator("#btn-panel").click();
  await launched;
  await options.waitForFunction(async () =>
    (await chrome.runtime.getContexts({})).some(view => view.contextType === "SIDE_PANEL"));
  const sidePanel = await worker.evaluate(() => chrome.sidePanel.getOptions({}));
  assert.equal(sidePanel.path, "sidepanel.html");
  const panel = await context.newPage();
  trackErrors(panel);
  await panel.setViewportSize({ width: 320, height: 700 });
  await panel.goto(new URL("sidepanel.html", worker.url()).href);
  await panel.locator(".tab-item").first().waitFor();
  assert.ok(await panel.locator("#btn-panel").isHidden());
  assert.ok(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await panel.getByRole("option", { name: /Project notes 3/ }).locator(".item-title").click();
  await panel.locator("#btn-protect-site").filter({ hasText: "work.example.test" }).waitFor();
  const activeRow = panel.getByRole("option", { name: /Project notes 3/ });
  await activeRow.getByRole("button", { name: "Keep", exact: true }).click();
  await activeRow.getByRole("button", { name: "Kept", exact: true }).waitFor();
  assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.autoDiscardable), false);
  await activeRow.getByRole("button", { name: "Kept", exact: true }).click();
  await activeRow.getByRole("button", { name: "Keep", exact: true }).waitFor();
  assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.autoDiscardable), true);
  await panel.locator("#btn-discard").click();
  await panel.locator("#action-status").filter({ hasText: "Put 8 tabs to sleep." }).waitFor({ timeout: 5000 });
  await panel.locator("#btn-protect-site").click();
  await panel.locator("#btn-protect-site:disabled").waitFor();
  await panel.locator("#btn-save-session").click();
  await panel.locator("#action-status").filter({ hasText: "Saved" }).waitFor();
  await options.locator("#snapshot-list .snapshot-item").filter({ hasText: "9 tabs" }).waitFor({ timeout: 3000 });
  assert.equal(await options.locator("#allowlist").inputValue(), "work.example.test");
  await panel.close();

  // Update banner appears in the popup when a newer release is cached and hides after dismissal.
  await worker.evaluate(() => chrome.storage.local.set({
    "tabCurb.updateState": {
      checkedAt: Date.now(),
      latestVersion: "99.0.0",
      releaseUrl: "https://github.com/marcusgrando/tabcurb/releases/tag/v99.0.0",
    },
  }));
  const updatePopup = await context.newPage();
  await updatePopup.setViewportSize({ width: 580, height: 600 });
  await updatePopup.goto(new URL("popup.html", worker.url()).href);
  await updatePopup.locator("#update-banner").waitFor({ state: "visible" });
  assert.equal(await updatePopup.locator("#update-link").innerText(), "v99.0.0");
  await updatePopup.locator("#btn-dismiss-update").click();
  assert.ok(await updatePopup.locator("#update-banner").isHidden());
  await updatePopup.reload();
  await updatePopup.locator(".tab-item").first().waitFor();
  assert.ok(await updatePopup.locator("#update-banner").isHidden(), "Dismissed update banner must stay hidden");
  await updatePopup.close();

  // Popup displays OS process RAM (without "JS"), shared renderer suffix + tooltip, and JS fallback label.
  const memPopup = await context.newPage();
  await memPopup.setViewportSize({ width: 580, height: 600 });
  const MiB = 1024 * 1024;
  await memPopup.addInitScript(({ MiB }) => {
    const origSend = chrome.runtime.sendMessage.bind(chrome.runtime) as (...args: unknown[]) => unknown;
    chrome.runtime.sendMessage = ((msg: any, ...rest: any[]) => {
      if (msg && msg.type === "get_status") {
        return Promise.resolve({
          config: { allowlist: [] },
          memory: {
            source: "native_host",
            usedBytes: 3 * 1024 * MiB,
            budgetBytes: 8 * 1024 * MiB,
            systemTotalBytes: 16 * 1024 * MiB,
            systemAvailableBytes: 8 * 1024 * MiB,
            metric: "pss",
            overBudget: false,
            checkedAt: Date.now(),
          },
          memoryBreakdown: {
            tabsBytes: 1850 * MiB,
            tabsCount: 4,
            incognitoBytes: 520 * MiB,
            incognitoLoadedCount: 2,
            incognitoTotalCount: 3,
            incognitoAccess: true,
            extensionsBytes: 544 * MiB,
            extensionsCount: 6,
            extensionProcessBytes: [286 * MiB, 140 * MiB, 58 * MiB, 20 * MiB],
            extensionHelpers: [
              { name: "1Password-BrowserSupport", bytes: 58 * MiB },
              { name: "chrome-native-host", bytes: 2 * MiB },
            ],
            browserBytes: 400 * MiB,
            browserCount: 1,
            gpuBytes: 300 * MiB,
            gpuCount: 1,
            servicesBytes: 192 * MiB,
            servicesCount: 4,
            networkServiceBytes: 65 * MiB,
            storageServiceBytes: 18 * MiB,
            audioServiceBytes: 36 * MiB,
            videoCaptureServiceBytes: 72 * MiB,
            otherBytes: 208 * MiB,
            otherRenderersCount: 80,
            otherRendererProcessBytes: [90 * MiB, 40 * MiB, ...Array(62).fill(MiB)],
          },
          online: true,
          loadedCount: 4,
          discardedCount: 0,
          protectedCount: 2,
          openTabs: [
            {
              id: 101, url: "https://meet.google.com/abc", title: "Google Meet", discarded: false, kept: false,
              idleMinutes: 0, protectedReason: "Audio", weightMultiplier: 1,
              memoryBytes: Math.round(1.4 * 1024 * MiB), memorySource: "process",
              sharedProcessTabs: 1, sharedProcessTotalBytes: Math.round(1.4 * 1024 * MiB),
              jsHeapBytes: null, hasUnsavedForm: false, isPwa: true, canKeep: false, canSleep: false, canClose: true,
            },
            {
              id: 102, url: "https://github.com/org/repo", title: "Shared Renderer Tab", discarded: false, kept: false,
              idleMinutes: 3, protectedReason: null, weightMultiplier: 1,
              memoryBytes: 210 * MiB, memorySource: "process",
              sharedProcessTabs: 2, sharedProcessTotalBytes: 420 * MiB,
              jsHeapBytes: null, hasUnsavedForm: false, isPwa: false, canKeep: true, canSleep: true, canClose: true,
            },
            {
              id: 103, url: "https://docs.example.test/page", title: "Fallback JS Tab", discarded: false, kept: false,
              idleMinutes: 5, protectedReason: null, weightMultiplier: 1.5,
              memoryBytes: 120 * MiB, memorySource: "js_heap",
              jsHeapBytes: 120 * MiB, hasUnsavedForm: false, isPwa: false, canKeep: true, canSleep: true, canClose: true,
            },
            {
              id: 104, url: "https://claude.ai/chat/123", title: "Draft Chat", discarded: false, kept: false,
              idleMinutes: 12, protectedReason: "Form", weightMultiplier: 1.2,
              memoryBytes: 320 * MiB, memorySource: "process",
              sharedProcessTabs: 1, sharedProcessTotalBytes: 320 * MiB,
              jsHeapBytes: null, hasUnsavedForm: true, isPwa: false, canKeep: false, canSleep: true, canClose: true,
            },
          ],
          recoverableSnapshot: null,
          updateAvailable: null,
          permissions: { nativeMessaging: true, hostAccess: false },
        });
      }
      return origSend(msg, ...rest);
    }) as typeof chrome.runtime.sendMessage;
  }, { MiB });
  await memPopup.goto(new URL("popup.html", worker.url()).href);
  await memPopup.locator(".tab-item").first().waitFor();
  const meetMeta = memPopup.getByRole("option", { name: /Google Meet/ }).locator(".item-meta");
  assert.equal(await meetMeta.innerText(), "PWA · 1.40 GB · meet.google.com · now");
  const sharedMeta = memPopup.getByRole("option", { name: /Shared Renderer Tab/ }).locator(".item-meta");
  assert.equal(await sharedMeta.innerText(), "~210 MB · shared · github.com · 3m idle");
  assert.equal(await sharedMeta.getAttribute("title"), "Shared Chrome renderer process: 420 MB across 2 tabs");
  const jsMeta = memPopup.getByRole("option", { name: /Fallback JS Tab/ }).locator(".item-meta");
  assert.equal(await jsMeta.innerText(), "JS 120 MB · docs.example.test · 5m idle");
  assert.match((await jsMeta.getAttribute("title")) ?? "", /JS heap estimate only/);
  const formRow = memPopup.getByRole("option", { name: /Draft Chat/ });
  assert.equal(await formRow.locator(".pill").innerText(), "Form");
  assert.match((await formRow.locator(".pill").getAttribute("title")) ?? "", /automatic sleep/i);
  const formSleepBtn = formRow.getByRole("button", { name: "Sleep", exact: true });
  assert.ok(await formSleepBtn.isVisible(), "Form-protected tabs must still offer manual Sleep");
  assert.match((await formSleepBtn.getAttribute("title")) ?? "", /unsaved form edits will be lost/i);
  await formSleepBtn.click();
  assert.ok(await memPopup.getByRole("dialog").isVisible());
  await memPopup.keyboard.press("Escape");
  assert.ok(await memPopup.getByRole("dialog").isHidden());
  assert.match(await memPopup.locator("#memory-legend").innerText(), /Incognito\s+520 MB/);
  await memPopup.locator("#btn-breakdown").click();
  await memPopup.locator("#memory-breakdown").waitFor({ state: "visible" });
  const breakdownText = await memPopup.locator("#memory-breakdown").innerText();
  assert.match(breakdownText, /Incognito.*2\/3 tabs.*520 MB/s);
  assert.match(breakdownText, /Extensions:\s+286 MB, 140 MB, 58 MB, \+1/);
  assert.match(breakdownText, /Ext\. helpers:\s+1Password-BrowserSupport 58 MB · chrome-native-host 2 MB/);
  assert.match(breakdownText, /Services:\s+Video 72 MB · Network 65 MB · Audio 36 MB · Storage 18 MB/);
  assert.match(breakdownText, /Other renderers:\s+90 MB, 40 MB, 1 MB, \+77/);
  assert.doesNotMatch(breakdownText, /Allow in Incognito/);
  await memPopup.setViewportSize({ width: 360, height: 600 });
  assert.ok(await memPopup.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await memPopup.close();

  // Quick setup translates native host missing errors into layperson steps and hides the guide once connected.
  const setupMockPage = await context.newPage();
  trackErrors(setupMockPage);
  await setupMockPage.addInitScript(() => {
    const params = new URLSearchParams(location.search);
    const legacy = params.has("legacy");
    const platform = params.get("os") ?? "MacIntel";
    const initialVersion = params.has("preUpdater") ? "0.11.1" : "0.13.3";
    let attempts = legacy ? 2 : 0;
    let connected = legacy;
    let grantedNative = legacy;
    Object.defineProperty(navigator, "userAgent", {
      value: `Mozilla/5.0 (${platform}) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36`,
      configurable: true,
    });
    Object.defineProperty(navigator, "platform", {
      value: platform,
      configurable: true,
    });
    const origContains = chrome.permissions.contains.bind(chrome.permissions);
    const origRequest = chrome.permissions.request.bind(chrome.permissions);
    chrome.permissions.contains = ((perms: chrome.permissions.Permissions) => {
      if (perms.permissions?.includes("nativeMessaging")) return Promise.resolve(grantedNative);
      return origContains(perms);
    }) as typeof chrome.permissions.contains;
    chrome.permissions.request = ((perms: chrome.permissions.Permissions) => {
      if (perms.permissions?.includes("nativeMessaging")) {
        grantedNative = true;
        return Promise.resolve(true);
      }
      return origRequest(perms);
    }) as typeof chrome.permissions.request;
    const origSend = chrome.runtime.sendMessage.bind(chrome.runtime) as (...args: unknown[]) => unknown;
    chrome.runtime.sendMessage = ((msg: any, ...rest: any[]) => {
      if (msg?.type === "test_native_host") {
        attempts += 1;
        if (attempts === 1) {
          return Promise.resolve({ ok: false, error: "Specified native messaging host not found." });
        }
        connected = true;
        return Promise.resolve({ ok: true, version: attempts < 3 ? initialVersion : "0.13.4", platform });
      }
      if (msg?.type === "uninstall_native_host") {
        (window as unknown as { __uninstallLog?: string[] }).__uninstallLog ??= [];
        (window as unknown as { __uninstallLog: string[] }).__uninstallLog.push("host");
        return Promise.resolve({ ok: true, removed: ["/mock/tabcurb-host"], warnings: [] });
      }
      if (msg?.type === "get_sync_status") {
        return Promise.resolve({
          enabled: false,
          syncDir: null,
          hostConnected: connected && grantedNative,
          hostVersion: connected && grantedNative ? (attempts < 3 ? initialVersion : "0.13.4") : null,
          hostUpdateAvailable: attempts < 3 && initialVersion === "0.11.1",
          supportsSparkle: platform === "MacIntel" && (attempts >= 3 || !params.has("standalone")),
          supportsUninstall: connected && grantedNative,
          hostOutdated: false,
          writable: false,
          lastSyncAt: null,
          lastError: null,
          deviceId: "dev-ui-1",
          deviceName: "Test-Mac",
        });
      }
      return origSend(msg, ...rest);
    }) as typeof chrome.runtime.sendMessage;
    chrome.management.uninstallSelf = ((opts?: chrome.management.UninstallOptions) => {
      (window as unknown as { __uninstallLog?: string[] }).__uninstallLog ??= [];
      (window as unknown as { __uninstallLog: string[] }).__uninstallLog.push(`self:${Boolean(opts?.showConfirmDialog)}`);
      return Promise.resolve();
    }) as typeof chrome.management.uninstallSelf;
  });
  await setupMockPage.goto(new URL("options.html?setup=1", worker.url()).href);
  await setupMockPage.locator("#setup-card").waitFor({ state: "visible" });
  assert.match(await setupMockPage.locator("#setup-terminal-step").innerText(), /Cmd\+Space.*Terminal.*Cmd\+V/s);
  assert.match(await setupMockPage.locator("#uninstall-cmd").innerText(), /native-host\/install\.sh.*--uninstall/);
  assert.match(await setupMockPage.locator("#uninstall-terminal-step").innerText(), /Cmd\+Space.*Terminal.*Cmd\+V/s);
  await setupMockPage.locator("#btn-setup-native").click();
  await setupMockPage.locator("#setup-native-status.err").waitFor({ state: "visible" });
  const missingErr = await setupMockPage.locator("#setup-native-status").innerText();
  assert.match(missingErr, /Helper not installed yet.*Terminal.*Retry/);
  assert.doesNotMatch(missingErr, /Specified native messaging host not found/);
  assert.ok(await setupMockPage.locator("#setup-native-guide").isVisible());
  assert.equal(await setupMockPage.locator("#btn-setup-native").innerText(), "Retry");
  await setupMockPage.locator("#btn-setup-native").click();
  await setupMockPage.locator("#setup-native-status").filter({ hasText: /Connected/ }).waitFor({ timeout: 3000 });
  assert.ok(await setupMockPage.locator("#setup-native-guide").isHidden(), "Sparkle 0.13.3 migrates without Quick setup");
  assert.match(await setupMockPage.locator("#setup-native-status").innerText(), /Connected \(v0\.13\.3/);
  await setupMockPage.evaluate(() => chrome.storage.local.remove("tabCurb.setupPending"));
  for (const os of ["Windows", "Linux", "MacIntel"]) {
    await setupMockPage.goto(new URL(`options.html?legacy=1&os=${os}`, worker.url()).href);
    await setupMockPage.locator("#native-status.ok").filter({ hasText: "v0.13.3" }).waitFor({ state: "attached" });
    assert.ok(await setupMockPage.locator("#setup-card").isHidden(), `${os} auto-updaters should not require setup`);
    const manual = os === "MacIntel" ? "standalone" : "preUpdater";
    await setupMockPage.goto(new URL(`options.html?legacy=1&${manual}=1&os=${os}`, worker.url()).href);
    await setupMockPage.locator("#setup-native-guide").waitFor({ state: "visible", timeout: 3000 });
    assert.match(await setupMockPage.locator("#setup-native-status").innerText(), /Connected.*once.*after the extension/i);
    const version = await setupMockPage.evaluate(() => chrome.runtime.getManifest().version);
    assert.ok((await setupMockPage.locator("#setup-install-cmd").innerText()).includes(version));
  }
  await setupMockPage.locator("#btn-setup-dismiss").click();
  await setupMockPage.reload();
  await setupMockPage.locator("#native-status").filter({ hasText: /after the extension/i }).waitFor({ state: "attached", timeout: 3000 });
  assert.ok(await setupMockPage.locator("#setup-card").isHidden(), "Dismissed migration should stay hidden");
  await setupMockPage.goto(new URL("options.html?legacy=1&standalone=1&setup=1", worker.url()).href);
  await setupMockPage.locator("#btn-setup-native").click();
  await setupMockPage.locator("#setup-native-status.ok").waitFor({ state: "visible" });
  assert.ok(await setupMockPage.locator("#setup-native-guide").isHidden(), "Install guide must hide once companion connects");
  assert.ok(await setupMockPage.locator("#btn-setup-native").isHidden());
  assert.match(await setupMockPage.locator("#setup-native-status").innerText(), /Connected \(v0\.13\.4/);
  await setupMockPage.locator("#btn-uninstall-all").click();
  await setupMockPage.locator("#uninstall-confirm").waitFor({ state: "visible" });
  assert.match(await setupMockPage.locator("#uninstall-confirm-note").innerText(), /Local Companion.*Chrome extension/i);
  await setupMockPage.locator("#btn-uninstall-confirm").click();
  await setupMockPage.waitForFunction(() => ((window as unknown as { __uninstallLog?: string[] }).__uninstallLog?.length ?? 0) === 2);
  const uninstallLog = await setupMockPage.evaluate(() => (window as unknown as { __uninstallLog?: string[] }).__uninstallLog);
  assert.deepEqual(uninstallLog, ["host", "self:false"]);
  await setupMockPage.close();

  const winSetupPage = await context.newPage();
  trackErrors(winSetupPage);
  await winSetupPage.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36",
      configurable: true,
    });
    Object.defineProperty(navigator, "platform", {
      value: "Win32",
      configurable: true,
    });
  });
  await winSetupPage.goto(new URL("options.html?setup=1", worker.url()).href);
  await winSetupPage.locator("#setup-card").waitFor({ state: "visible" });
  assert.match(await winSetupPage.locator("#setup-install-cmd").innerText(), /native-host\/install\.ps1/);
  assert.match(await winSetupPage.locator("#setup-terminal-step").innerText(), /PowerShell.*Start menu.*Ctrl\+V/s);
  assert.match(await winSetupPage.locator("#uninstall-cmd").innerText(), /native-host\/install\.ps1.*-Uninstall/);
  assert.match(await winSetupPage.locator("#uninstall-terminal-step").innerText(), /PowerShell.*Start menu.*Ctrl\+V/s);
  await winSetupPage.close();

  // ChromeOS hides companion install/uninstall commands while keeping extension uninstall available.
  const crosSetupPage = await context.newPage();
  trackErrors(crosSetupPage);
  await crosSetupPage.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36",
      configurable: true,
    });
    Object.defineProperty(navigator, "platform", {
      value: "Linux x86_64",
      configurable: true,
    });
  });
  await crosSetupPage.goto(new URL("options.html?setup=1", worker.url()).href);
  await crosSetupPage.locator("#setup-card").waitFor({ state: "visible" });
  assert.ok(await crosSetupPage.locator("#setup-native-guide").isHidden());
  assert.ok(await crosSetupPage.locator("#btn-setup-native").isHidden());
  assert.match(await crosSetupPage.locator("#setup-native-status").innerText(), /ChromeOS/);
  assert.ok(await crosSetupPage.locator("#system-install-cmd-row").isHidden());
  assert.ok(await crosSetupPage.locator("#uninstall-manual-wrap").isHidden());
  assert.ok(await crosSetupPage.locator("#btn-uninstall-all").isVisible());
  await crosSetupPage.close();

  assert.deepEqual(consoleErrors, [], "options.html and popup.html must load without CSP or runtime console errors");

  console.log("Settings and tab palette passed in Chromium.");
} finally {
  await context.close();
}
