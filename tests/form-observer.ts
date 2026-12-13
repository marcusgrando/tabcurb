import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { chromium, type BrowserContext } from "playwright-core";
import type { StatusPayload } from "../src/shared/types.ts";

const cache = path.join(homedir(), ".cache", "tabcurb");
await mkdir(cache, { recursive: true });
const dir = await mkdtemp(path.join(cache, "form-test-"));
const extension = path.join(dir, "extension");
const launch = () => chromium.launchPersistentContext(path.join(dir, "profile"), {
  channel: "chromium",
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
let context: BrowserContext | undefined;
try {
  // Seed a disposable profile with page access. Run every assertion with the shipping manifest.
  await cp(path.resolve(import.meta.dir, "../dist"), extension, { recursive: true });
  const manifestPath = path.join(extension, "manifest.json");
  const original = await readFile(manifestPath, "utf8");
  const seed = JSON.parse(original);
  seed.permissions.push("scripting");
  seed.optional_permissions = seed.optional_permissions.filter((p: string) => p !== "scripting");
  seed.host_permissions = seed.optional_host_permissions;
  delete seed.optional_host_permissions;
  await writeFile(manifestPath, JSON.stringify(seed));
  context = await launch();
  const setup = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await setup.evaluate(() => chrome.storage.local.set({
    "tabCurb.config": { protectUnsavedForms: false, startupSweep: false, memoryBudgetMode: "fixed_gb", memoryBudgetGb: 512 },
  }));
  await context.close();
  await writeFile(manifestPath, original);
  context = await launch();
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const options = await context.newPage();
  await options.goto(new URL("options.html", worker.url()).href);
  const url = "https://planner.example.test/";
  const child = "https://editor.example.test/";
  const chat = "https://chat.example.test/";
  await context.route(url, route => route.fulfill({ contentType: "text/html", body: `
    <input id="title"><input id="helper" style="width:0;height:0;padding:0;border:0">
    <form role="search"><input id="search"></form>
    <search><input id="landmark-search"></search>
    <input id="inputmode-search" inputmode="search">
    <input id="enterkey-search" enterkeyhint="search">
    <input id="autocomplete-filter" aria-autocomplete="list">
    <input type="password"><input type="date"><input type="checkbox">
    <form id="draft"><button type="reset">Reset</button></form><input form="draft" type="checkbox" id="confirm">
    <input form="draft" type="radio" name="group" id="a" checked>
    <input form="draft" type="radio" name="group" id="b">
    <select form="draft" size="2"><option selected>A</option><option>B</option></select>
    <iframe name="saved" hidden></iframe>
    <form id="ajax-form" action="/saved" target="saved">
      <input id="ajax-title" value="Saved v1">
      <div id="ajax-note" contenteditable="true"></div>
      <button id="ajax-save" type="submit">Save</button>
    </form>
    <div id="modal"><input id="modal-input"></div>
    <iframe src="${child}"></iframe>
    <script>
      document.querySelector("#title").value = "Existing plan";
      window.rejectNextSubmit = false;
      document.querySelector("#ajax-form").addEventListener("submit", e => {
        if (!window.rejectNextSubmit && !window.failSave) return;
        e.preventDefault();
        const input = document.querySelector("#ajax-title");
        if (window.rejectNextSubmit) {
          input.setAttribute("aria-invalid", "true");
        } else {
          input.removeAttribute("aria-invalid");
          fetch("/save", { method: "POST" }).then(response => {
            document.body.dataset.saved = String(response.status);
          });
        }
      });
    </script>` }));
  await context.route(child, route => route.fulfill({ contentType: "text/html", body: '<div contenteditable>Note</div>' }));
  // Chat composers clear themselves by script (ProseMirror/TipTap/Slate markup) or unmount on SPA route swap.
  await context.route(chat, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: `
    <textarea id="message"></textarea>
    <div id="composer" contenteditable="true"><p data-placeholder="How can I help you today?" class="is-empty is-editor-empty"><br class="ProseMirror-trailingBreak"></p></div>
    <div id="slate" contenteditable="true" style="min-height:20px"><span contenteditable="false" data-slate-placeholder="true" style="pointer-events:none">Write a reply...</span><span id="slate-text">\u200B</span></div>
    <div id="task-editor" contenteditable="true"><input type="checkbox"><p>Initial</p></div>
    <script>
      window.send = () => {
        document.querySelector("#message").value = "";
        document.querySelector("#composer").innerHTML =
          '<p data-placeholder="Reply to Claude..." class="is-empty is-editor-empty"><br class="ProseMirror-trailingBreak"></p>';
      };
      window.clearSlate = () => {
        document.querySelector("#slate").innerHTML =
          '<span contenteditable="false" data-slate-placeholder="true">New reply...</span><span id="slate-text">\uFEFF</span>';
      };
      window.sendAndNavigate = () => {
        history.pushState({}, "", "/chat/abc-123");
        document.querySelector("#composer").remove();
        const next = document.createElement("div");
        next.id = "composer";
        next.contentEditable = "true";
        next.innerHTML = '<p data-placeholder="Reply to Claude..." class="is-empty is-editor-empty"><br class="ProseMirror-trailingBreak"></p>';
        document.body.append(next);
      };
    </script>` }));
  const page = await context.newPage();
  await page.goto(url);
  const debuggerSession = await context.newCDPSession(page);
  const { frameTree } = await debuggerSession.send("Page.getFrameTree");
  let isolatedWorld: number | undefined;
  const uncaughtExceptions: string[] = [];
  debuggerSession.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.name === "TabCurb" && context.auxData?.frameId === frameTree.frame.id) isolatedWorld = context.id;
  });
  debuggerSession.on("Runtime.executionContextsCleared", () => { isolatedWorld = undefined; });
  debuggerSession.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
    uncaughtExceptions.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
  });
  await debuggerSession.send("Runtime.enable");
  // Inspect the isolated world even after Chrome withdraws the extension's scripting API.
  // "idle" means installed but not yet authorized by the worker.
  const waitForObserver = async (expected: "missing" | "idle" | "active") => {
    const deadline = Date.now() + 3000;
    let state: unknown;
    do {
      const read = isolatedWorld && await debuggerSession.send("Runtime.evaluate", {
        contextId: isolatedWorld,
        expression: "(() => { const obs = globalThis[Symbol.for('tabCurb.formObserver')]; return obs ? (obs.active ? 'active' : 'idle') : 'missing'; })()",
      });
      state = read ? read.result.value : "missing";
      if (state === expected) return;
      await Bun.sleep(20);
    } while (Date.now() < deadline);
    assert.fail(`Observer is ${state}, expected ${expected}`);
  };
  const status = async (address = url) => {
    const result: StatusPayload = await options.evaluate(() => chrome.runtime.sendMessage({ type: "get_status" }));
    return result.openTabs.find(tab => tab.url === address)!;
  };
  const expectDirty = async (expected: boolean, why: string, address = url) =>
    assert.equal((await status(address)).hasUnsavedForm, expected, why);
  const configure = async (enabled: boolean) => {
    await options.evaluate(async protectUnsavedForms => {
      const key = "tabCurb.config";
      const values = await chrome.storage.local.get(key);
      await chrome.storage.local.set({ [key]: { ...values[key], protectUnsavedForms } });
    }, enabled);
    await options.waitForFunction(async expected =>
      (await chrome.scripting.getRegisteredContentScripts()).length === Number(expected), enabled);
    await waitForObserver(enabled ? "idle" : "missing");
  };
  const title = page.locator("#title");
  await expectDirty(false, "protection is off");
  await configure(true);
  const storageAccess = await debuggerSession.send("Runtime.evaluate", {
    contextId: isolatedWorld, awaitPromise: true,
    expression: "chrome.storage.local.get('tabCurb.config').then(() => true, () => false)",
  });
  assert.equal(storageAccess.result.value, false, "page observer cannot read profile data");
  await expectDirty(false, "app-populated title on an already open page");
  await title.evaluate((el: HTMLInputElement) => {
    el.value = "Restored plan";
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  await page.locator("[type=password]").fill("ignored");
  await page.locator("#helper").press("x");
  await page.locator("#search").press("x");
  await page.locator("#landmark-search").press("x");
  await page.locator("#inputmode-search").press("x");
  await page.locator("#enterkey-search").press("x");
  await page.locator("#autocomplete-filter").press("x");
  await page.locator("[type=date]").fill("2026-11-22");
  await page.locator("[type=checkbox]").first().check();
  await expectDirty(false, "synthetic input, password, search/filter controls and standalone toggles");
  await Bun.sleep(200);
  await waitForObserver("idle");
  await title.press("End");
  await waitForObserver("active");
  await title.press("x");
  await expectDirty(true, "first real edit after a cached clean sample");
  await options.bringToFront();
  const dirtyTab = await status();
  const { id } = dirtyTab;
  assert.equal(dirtyTab.protectedReason, "Form", "dirty tab reports Form protection");
  assert.equal(dirtyTab.canSleep, true, "dirty Form tab still exposes manual Sleep");
  await page.bringToFront();
  await title.press("ControlOrMeta+z");
  await expectDirty(false, "undo restored the pre-edit value");
  await page.locator("#confirm").check();
  await expectDirty(true, "external form checkbox");
  await page.locator("#confirm").uncheck();
  await expectDirty(false, "checkbox restored");
  await page.locator("#confirm").check();
  await page.getByRole("button", { name: "Reset" }).click();
  assert.equal(await page.locator("#confirm").isChecked(), false);
  await options.waitForFunction(async id => {
    const status: StatusPayload = await chrome.runtime.sendMessage({ type: "get_status" });
    return status.openTabs.find(tab => tab.id === id)?.hasUnsavedForm === false;
  }, id, { timeout: 4000, polling: 100 });
  await page.locator("#b").check();
  await expectDirty(true, "radio group changed");
  await page.locator("#a").check();
  await expectDirty(false, "radio group restored");
  await page.locator("select").press("ArrowDown");
  assert.equal(await page.locator("select").inputValue(), "B");
  await expectDirty(true, "form selection changed");
  await page.locator("select").press("ArrowUp");
  await expectDirty(false, "selection restored");
  const editor = page.frameLocator("iframe[src]").locator("[contenteditable]");
  await editor.press("End");
  await editor.press("x");
  await expectDirty(true, "trusted edit in a cross-origin frame");
  await editor.press("Backspace");
  await expectDirty(false, "frame editor restored");
  await editor.fill("");
  await editor.fill("Note");
  await expectDirty(false, "rich text restored after replacing its contents");

  await context.route(url + "save", route => route.fulfill({ status: 500, body: "Save failed" }));
  await context.route(url + "saved*", route => route.fulfill({ status: 200, body: "Saved" }));
  const ajaxTitle = page.locator("#ajax-title");
  const ajaxNote = page.locator("#ajax-note");
  await ajaxTitle.press("End");
  await ajaxTitle.press("2");
  await ajaxNote.click();
  await ajaxNote.pressSequentially("Saved note");
  await expectDirty(true, "AJAX form edit before submit");
  await page.evaluate(() => { (window as unknown as { rejectNextSubmit: boolean }).rejectNextSubmit = true; });
  await page.locator("#ajax-save").click();
  await Bun.sleep(50);
  await expectDirty(true, "failed AJAX form validation keeps draft protected");
  await page.evaluate(() => { Object.assign(window, { rejectNextSubmit: false, failSave: true }); });
  await page.locator("#ajax-save").click();
  await page.waitForFunction(() => document.body.dataset.saved === "500");
  await options.bringToFront();
  assert.equal((await status()).protectedReason, "Form", "an intercepted submit can still fail after validation");
  await page.bringToFront();
  await page.evaluate(() => { Object.assign(window, { failSave: false }); });
  await page.locator("#ajax-save").click();
  await Bun.sleep(50);
  await expectDirty(false, "native form submission re-baselines fields");
  await ajaxTitle.press("End");
  await ajaxTitle.press("3");
  await expectDirty(true, "subsequent edit after submit is protected");
  await ajaxTitle.press("Backspace");
  await expectDirty(false, "reverting to post-submit value clears protection");

  // Closed/inert/disabled modal pauses protection and restores it if reopened with draft intact.
  const modalInput = page.locator("#modal-input");
  await modalInput.fill("modal draft");
  await expectDirty(true, "visible modal draft");
  await page.locator("#modal").evaluate(el => el.setAttribute("inert", ""));
  await expectDirty(false, "inert modal pauses Form protection");
  await page.locator("#modal").evaluate(el => el.removeAttribute("inert"));
  await expectDirty(true, "reopening modal with draft restores Form protection");
  await modalInput.evaluate(el => el.remove());
  await expectDirty(false, "unmounting an edited control clears Form protection");

  const chatPage = await context.newPage();
  await chatPage.goto(chat);
  const message = chatPage.locator("#message");
  const composer = chatPage.locator("#composer");
  await message.fill("Ship it");
  await composer.click();
  await composer.pressSequentially("Shipped");
  await expectDirty(true, "unsent chat drafts", chat);
  await chatPage.evaluate(() => (window as unknown as { send(): void }).send());
  await expectDirty(false, "ProseMirror composer cleared with different placeholder after sending", chat);

  // Embedded media without text in contenteditable still counts as a draft until cleared.
  await composer.click();
  await composer.press("a");
  await composer.evaluate(el => {
    el.innerHTML = '<p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></p>';
  });
  await expectDirty(true, "pasted image without text stays protected", chat);
  await chatPage.evaluate(() => (window as unknown as { send(): void }).send());
  await expectDirty(false, "clearing pasted image releases protection", chat);

  // Clearing one composer while another still has a draft keeps protection until both clear.
  await message.fill("Next");
  await composer.click();
  await composer.pressSequentially("Next");
  await expectDirty(true, "a new draft after the app cleared the composers", chat);
  await composer.evaluate(el => {
    el.innerHTML = '<p data-placeholder="Reply to Claude..." class="is-empty is-editor-empty"><br class="ProseMirror-trailingBreak"></p>';
  });
  await expectDirty(true, "the textarea draft is still pending", chat);
  await message.evaluate((el: HTMLTextAreaElement) => { el.value = ""; });
  await expectDirty(false, "both composers cleared", chat);

  // Slate-style placeholder node + zero-width characters clear cleanly.
  const slate = chatPage.locator("#slate");
  await slate.click();
  await slate.pressSequentially("Reply");
  await expectDirty(true, "Slate editor draft", chat);
  await chatPage.evaluate(() => (window as unknown as { clearSlate(): void }).clearSlate());
  await expectDirty(false, "Slate editor cleared with new placeholder text and zero-width char", chat);

  // Contenteditable containing a nested task-list checkbox still computes a comparable signature.
  const taskEditor = chatPage.locator("#task-editor");
  await taskEditor.locator("p").click();
  await taskEditor.press("End");
  await taskEditor.press("!");
  await expectDirty(true, "contenteditable with nested checkbox marks dirty", chat);
  await taskEditor.press("Backspace");
  await expectDirty(false, "contenteditable with nested checkbox clears when reverted", chat);

  // SPA navigation that unmounts the landing composer (Claude /new -> /chat/:id) clears Form protection.
  await composer.click();
  await composer.pressSequentially("First prompt");
  await expectDirty(true, "new-chat prompt before send", chat);
  await chatPage.evaluate(() => (window as unknown as { sendAndNavigate(): void }).sendAndNavigate());
  const chatUrlAfterNav = chatPage.url();
  await expectDirty(false, "unmounting landing composer on SPA route transition clears Form", chatUrlAfterNav);

  // Only a second request for this page may override a live draft.
  await message.fill("Manual sleep test");
  await expectDirty(true, "draft before manual sleep", chatUrlAfterNav);
  await options.bringToFront();
  const chatStatus = await status(chatUrlAfterNav);
  assert.equal(chatStatus.protectedReason, "Form");
  assert.equal(chatStatus.canSleep, true);
  assert.deepEqual(
    await options.evaluate(tabId => chrome.runtime.sendMessage({ type: "discard_tab", tabId }), chatStatus.id),
    { ok: false, confirmationRequired: true },
  );
  assert.equal((await status(chatUrlAfterNav)).discarded, false);
  assert.deepEqual(
    await options.evaluate(tabId => chrome.runtime.sendMessage({ type: "discard_tab", tabId, confirmedUrl: "https://other.test/" }), chatStatus.id),
    { ok: false },
  );
  assert.deepEqual(
    await options.evaluate(({ tabId, confirmedUrl }) => chrome.runtime.sendMessage({ type: "discard_tab", tabId, confirmedUrl }),
      { tabId: chatStatus.id, confirmedUrl: chatStatus.url }),
    { ok: true },
  );
  const chatAfterDiscard = await status(chatUrlAfterNav);
  assert.equal(chatAfterDiscard.discarded, true, "manually slept Form tab must be discarded");
  await chatPage.close();
  await page.bringToFront();
  await configure(false);
  await title.press("y");
  await configure(true);
  await expectDirty(false, "re-enabling starts fresh on an open page");
  await page.reload();
  await waitForObserver("idle");
  await expectDirty(false, "app-populated title on a newly registered document");
  await title.press("End");
  await title.press("x");
  await expectDirty(true, "edits observed after navigation");
  await page.reload();
  await waitForObserver("idle");
  await debuggerSession.send("Runtime.evaluate", {
    contextId: isolatedWorld,
    expression: "delete chrome.runtime",
  });
  await title.press("End");
  await title.press("x");
  assert.deepEqual(uncaughtExceptions, [], "missing chrome.runtime does not throw");
  await waitForObserver("missing");
  await page.reload();
  await waitForObserver("idle");
  await debuggerSession.send("Runtime.evaluate", {
    contextId: isolatedWorld,
    expression: "delete chrome.runtime.id",
  });
  await title.press("End");
  await title.press("x");
  assert.deepEqual(uncaughtExceptions, [], "invalidated chrome.runtime.id does not throw");
  await waitForObserver("missing");
  await page.reload();
  await waitForObserver("idle");
  await debuggerSession.send("Runtime.evaluate", {
    contextId: isolatedWorld,
    expression: "chrome.runtime.sendMessage = () => { throw new Error('Extension context invalidated.'); }",
  });
  await title.press("End");
  await title.press("x");
  await waitForObserver("missing");
  assert.deepEqual(uncaughtExceptions, [], "synchronous sendMessage failure tears down without unhandled rejections");
  await page.reload();
  await waitForObserver("idle");

  // Security regressions: DOM clobbering cannot forge PiP, block observer install, or crash radio forms.
  const httpPipUrl = "http://clobber-pip.example.test/";
  await context.route(httpPipUrl, route => route.fulfill({
    contentType: "text/html",
    body: `<form id="documentPictureInPicture"><input name="window"></form>`,
  }));
  const httpPipPage = await context.newPage();
  await httpPipPage.goto(httpPipUrl);

  const clobberObsUrl = "https://clobber-obs.example.test/";
  await context.route(clobberObsUrl, route => route.fulfill({
    contentType: "text/html",
    body: `<div id="tabCurbFormObserver"></div><input id="draft"><form id="clobber-form"><input name="elements"><input name="checkValidity"><input type="radio" name="grp" id="r1"><input type="radio" name="grp" id="r2"><button id="clobber-submit" type="submit">Go</button></form><script>document.querySelector("#clobber-form").addEventListener("submit", e => e.preventDefault());</script>`,
  }));
  await configure(false);
  const clobberObsPage = await context.newPage();
  const cdpClobber = await context.newCDPSession(clobberObsPage);
  const clobberExceptions: string[] = [];
  cdpClobber.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
    clobberExceptions.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
  });
  await cdpClobber.send("Runtime.enable");
  await clobberObsPage.goto(clobberObsUrl);
  await configure(true);
  await clobberObsPage.locator("#r1").click();
  await clobberObsPage.locator("#clobber-submit").click();
  await Bun.sleep(50);
  await clobberObsPage.locator("#draft").fill("edited");
  assert.deepEqual(clobberExceptions, [], "DOM clobbering must not cause uncaught exceptions in form-observer");

  // Security regression: a hung background tab or slow cross-origin iframe must not freeze
  // get_status beyond the script timeout, and live discard must fail closed to preserve drafts.
  const hungUrl = "https://hung-tab.example.test/";
  const hungFrameUrl = "https://hung-ad.example.test/";
  await context.route(hungUrl, route => route.fulfill({
    contentType: "text/html",
    body: `<input id="draft"><iframe src="${hungFrameUrl}"></iframe>`,
  }));
  await context.route(hungFrameUrl, route => route.fulfill({ contentType: "text/html", body: "<div>ad</div>" }));
  const hungPage = await context.newPage();
  await hungPage.goto(hungUrl);
  await hungPage.locator("#draft").fill("unsaved draft");
  await options.bringToFront();

  const httpPipTab = await status(httpPipUrl);
  assert.equal(httpPipTab.protectedReason, null, "DOM clobbering on http:// must not forge PiP protection");
  assert.equal(httpPipTab.canSleep, true, "DOM-clobbered http:// tab must remain sleepable");
  await expectDirty(true, "DOM clobbering #tabCurbFormObserver and form[name=elements] must not break form protection", clobberObsUrl);

  // 1) Slow cross-origin iframe stalls allFrames while main frame stays responsive:
  //    get_status must still see the main-frame draft quickly and discard_tab must fail closed.
  const adFrame = hungPage.frames().find(f => f.url() === hungFrameUrl);
  assert.ok(adFrame, "cross-origin ad iframe must be loaded");
  const hungTabId = await options.evaluate(async (targetUrl: string) => {
    const found = await chrome.tabs.query({ url: targetUrl });
    return found[0]?.id;
  }, hungUrl);
  assert.equal(typeof hungTabId, "number", "hung tab id must be resolvable");
  adFrame.evaluate(() => { const end = Date.now() + 2500; while (Date.now() < end) {} }).catch(() => {});
  await Bun.sleep(100);
  const iframeStatusStart = Date.now();
  const iframeStatus = await status(hungUrl);
  const iframeStatusMs = Date.now() - iframeStatusStart;
  assert.ok(iframeStatusMs < 1500, `Expected get_status to time out slow iframe quickly, took ${iframeStatusMs}ms`);
  assert.equal(iframeStatus.hasUnsavedForm, true, "main-frame draft must stay visible when a cross-origin iframe stalls");
  const iframeDiscard = await options.evaluate(tabId => chrome.runtime.sendMessage({ type: "discard_tab", tabId }), hungTabId);
  assert.deepEqual(iframeDiscard, { ok: false }, "discard_tab must fail closed when a subframe stalls");
  await Bun.sleep(2500);

  // 2) Busy main thread on an unsampled tab with a fresh draft:
  //    discard_tab must fail closed (never discarding the draft) and get_status must stay bounded.
  const busyMainUrl = "https://busy-main.example.test/";
  await context.route(busyMainUrl, route => route.fulfill({ contentType: "text/html", body: `<input id="draft">` }));
  const busyMainPage = await context.newPage();
  await busyMainPage.goto(busyMainUrl);
  await busyMainPage.locator("#draft").fill("fresh unsampled draft");
  await options.bringToFront();
  const busyMainTabId = await options.evaluate(async (targetUrl: string) => {
    const found = await chrome.tabs.query({ url: targetUrl });
    return found[0]?.id;
  }, busyMainUrl);
  assert.equal(typeof busyMainTabId, "number", "busy main tab id must be resolvable");
  busyMainPage.evaluate(() => { const end = Date.now() + 2500; while (Date.now() < end) {} }).catch(() => {});
  await Bun.sleep(100);
  const discardStart = Date.now();
  const busyDiscard = await options.evaluate(tabId => chrome.runtime.sendMessage({ type: "discard_tab", tabId }), busyMainTabId);
  const discardMs = Date.now() - discardStart;
  assert.deepEqual(busyDiscard, { ok: false }, "discard_tab must fail closed when the main thread times out");
  assert.ok(discardMs < 1500, `Expected discard_tab timeout to stay bounded, took ${discardMs}ms`);
  const statusStart = Date.now();
  await options.evaluate(() => chrome.runtime.sendMessage({ type: "get_status" }));
  const elapsedMs = Date.now() - statusStart;
  assert.ok(elapsedMs < 1500, `Expected get_status to time out hung tab quickly, took ${elapsedMs}ms`);
  const stillLoaded = await options.evaluate(async (tabId: number) => !(await chrome.tabs.get(tabId)).discarded, busyMainTabId!);
  assert.equal(stillLoaded, true, "busy tab with unsaved draft must remain loaded");
  await Bun.sleep(2500);
  await httpPipPage.close();
  await clobberObsPage.close();
  await hungPage.close();
  await busyMainPage.close();
  await page.bringToFront();
  await page.reload();
  await waitForObserver("idle");

  await options.evaluate(() => chrome.permissions.remove({ permissions: ["scripting"] }));
  await waitForObserver("missing");
  await page.reload();
  await title.press("x");
  await waitForObserver("missing");
  await expectDirty(false, "revoking page access clears protection");
  assert.deepEqual(uncaughtExceptions, [], "no uncaught exceptions in page observer");
  console.log("Form protection passed in Chromium.");
} finally {
  await context?.close();
  await rm(dir, { recursive: true, force: true });
}
