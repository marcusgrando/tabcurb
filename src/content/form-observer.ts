interface FormObserverHandle {
  readonly dirty: boolean;
  readonly active: boolean;
}

const OBSERVER_KEY = Symbol.for("tabCurb.formObserver");
const formElementsGetter = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements")?.get;
const formCheckValidity = HTMLFormElement.prototype.checkValidity;
const nodeIsConnectedGetter = Object.getOwnPropertyDescriptor(Node.prototype, "isConnected")?.get;
const nodeTextContentGetter = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")?.get;
const nodeContains = Node.prototype.contains;
const elementQuerySelector = Element.prototype.querySelector;
const elementQuerySelectorAll = Element.prototype.querySelectorAll;
const elementMatches = Element.prototype.matches;
const elementClosest = Element.prototype.closest;
const elementTagNameGetter = Object.getOwnPropertyDescriptor(Element.prototype, "tagName")?.get;
const elementGetAttribute = Element.prototype.getAttribute;

const INACTIVE_CONTEXT = '[inert], [aria-hidden="true"], [aria-readonly="true"]';
const EXCLUDED_CONTEXT = `${INACTIVE_CONTEXT}, header, nav, search, [role="toolbar"], [role="search"], [role="navigation"], [role="menubar"], [role="searchbox"], [role="combobox"]`;
const EXCLUDED_CONTROL = '[inputmode="search" i], [enterkeyhint="search" i], [aria-autocomplete]:not([aria-autocomplete="none" i])';
const PLACEHOLDER_SELECTOR = '[aria-hidden="true"], [data-slate-placeholder]';
const MEDIA_SELECTOR = "img, video, audio, iframe, object, embed, canvas, hr, table";
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;

function isConnected(node: Node): boolean {
  return nodeIsConnectedGetter ? Boolean(nodeIsConnectedGetter.call(node)) : node.isConnected;
}

function getObserverHandle(): FormObserverHandle | undefined {
  return (globalThis as Record<symbol, FormObserverHandle | undefined>)[OBSERVER_KEY];
}

function setObserverHandle(handle: FormObserverHandle | undefined): void {
  const store = globalThis as Record<symbol, FormObserverHandle | undefined>;
  if (handle) store[OBSERVER_KEY] = handle;
  else delete store[OBSERVER_KEY];
}

function hasRuntime(): boolean {
  return typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
}

function installObserver() {
  if (getObserverHandle() || !hasRuntime() || !chrome.runtime.onMessage) return;
  if (chrome.extension?.inIncognitoContext) return;
  const controller = new AbortController();
  // Signature of each field before its pending edit. undefined: no comparable signature.
  const originals = new WeakMap<HTMLElement, string | undefined>();
  // Edited fields are compared with their originals when the flag is read, never on the keystroke path.
  const edited = new Set<HTMLElement>();
  let active = false;
  let authorizing = false;

  function stop() {
    active = false;
    controller.abort();
    edited.clear();
    setObserverHandle(undefined);
    try {
      if (typeof chrome !== "undefined") chrome.runtime?.onMessage?.removeListener(onMessage);
    } catch {
      // Extension context may already be invalidated.
    }
  }
  function onMessage(message: unknown) {
    if (message === "tabcurb-stop-form-observer") stop();
  }
  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch {
    return;
  }
  setObserverHandle({
    get active() { return active; },
    get dirty() { return hasPendingEdits(); },
  });

  // Cheap checks only. Edited fields skip the layout checks in eligible() on later keystrokes.
  function control(event: Event): HTMLElement | undefined {
    if (!event.isTrusted) return;
    if (!hasRuntime()) {
      stop();
      return;
    }
    const target = event.composedPath()[0];
    const element = target instanceof HTMLLabelElement ? target.control : target;
    if (!(element instanceof HTMLElement)) return;
    let el: HTMLElement = element;
    if (el instanceof HTMLInputElement) {
      if (el.disabled || el.readOnly || /^(password|hidden|search|button|image|reset|submit)$/.test(el.type)) return;
      if (!el.form && !/^(text|email|url|tel)$/.test(el.type)) return;
    } else if (el instanceof HTMLTextAreaElement) {
      if (el.disabled || el.readOnly) return;
    } else if (el instanceof HTMLSelectElement) {
      if (el.disabled || !el.form) return;
    } else {
      if (!el.isContentEditable) return;
      while (el.parentElement?.isContentEditable) el = el.parentElement;
    }
    return el;
  }

  function eligible(el: HTMLElement): boolean {
    if (
      elementClosest.call(el, EXCLUDED_CONTEXT) ||
      elementMatches.call(el, EXCLUDED_CONTROL) ||
      elementMatches.call(el, ":disabled") ||
      !el.offsetWidth ||
      !el.offsetHeight
    ) {
      return false;
    }
    return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }

  function isInactive(el: HTMLElement): boolean {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el.disabled || el.readOnly) return true;
    } else if (el instanceof HTMLSelectElement) {
      if (el.disabled) return true;
    } else if (!el.isContentEditable) {
      return true;
    }
    return Boolean(elementClosest.call(el, INACTIVE_CONTEXT) || elementMatches.call(el, ":disabled"));
  }

  // Only a local fingerprint survives the event. Long edits usually differ in length alone.
  function fingerprint(value: string, original?: string): string {
    const prefix = value.length + ":";
    if (original && !original.startsWith(prefix)) return prefix;
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    return prefix + hash;
  }

  const EMPTY_FINGERPRINT = fingerprint("");

  function visibleEditableText(el: HTMLElement): string {
    if (!elementQuerySelector.call(el, PLACEHOLDER_SELECTOR)) {
      return (nodeTextContentGetter ? nodeTextContentGetter.call(el) : el.textContent) ?? "";
    }
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node instanceof Element) {
          return elementMatches.call(node, PLACEHOLDER_SELECTOR)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let text = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeValue) text += node.nodeValue;
    }
    return text;
  }

  // Rich editors (ProseMirror, TipTap, Lexical, Slate) vary empty markup, placeholder attributes,
  // and trailing breaks across states, so compare semantic text and embedded media instead of raw innerHTML.
  function editableSignature(el: HTMLElement, original?: string): string {
    const text = visibleEditableText(el)
      .replace(ZERO_WIDTH_RE, "")
      .replace(/\u00A0/g, " ")
      .replace(/\r\n?/g, "\n")
      .trim();
    const mediaNodes = elementQuerySelectorAll.call(el, MEDIA_SELECTOR);
    if (mediaNodes.length === 0) return fingerprint(text, original);
    const media = Array.from(mediaNodes, node => {
      const tag = elementTagNameGetter ? elementTagNameGetter.call(node) : node.tagName;
      const src = elementGetAttribute.call(node, "src") ?? "";
      return src ? `${tag}:${src}` : tag;
    }).join(",");
    return fingerprint(`${text}\0${media}`, original);
  }

  function signature(el: HTMLElement, original?: string): string | undefined {
    if (el instanceof HTMLSelectElement) return Array.from(el.selectedOptions, option => option.index).join(",");
    if (el instanceof HTMLInputElement) {
      if (el.type === "password") return;
      if (el.type === "checkbox" || el.type === "radio") return String(el.checked);
      return fingerprint(el.value, original);
    }
    if (el instanceof HTMLTextAreaElement) return fingerprint(el.value, original);
    return editableSignature(el, original);
  }

  function controls(el: HTMLElement): HTMLElement[] {
    if (!(el instanceof HTMLInputElement) || el.type !== "radio" || !el.name || !el.form) return [el];
    // Bypass HTMLFormElement named-property overrides (e.g. <input name="elements">).
    const formElements = formElementsGetter ? formElementsGetter.call(el.form) : el.form.elements;
    if (!(formElements instanceof HTMLFormControlsCollection)) return [el];
    const group = formElements.namedItem(el.name);
    if (!(group instanceof RadioNodeList)) return [el];
    return Array.from(group).filter((radio): radio is HTMLInputElement =>
      radio instanceof HTMLInputElement && radio.type === "radio" && radio.name === el.name);
  }

  // Records the signature before an edit starts. Pickers and toggles can emit input without beforeinput.
  function remember(event: Event) {
    const el = control(event);
    if (!el || edited.has(el) || !eligible(el)) return;
    if (event.type !== "pointerdown") void authorize();
    for (const field of controls(el)) {
      if (!edited.has(field)) originals.set(field, signature(field));
    }
  }
  function changed(event: Event) {
    const el = control(event);
    if (!el || edited.has(el) || !eligible(el)) return;
    void authorize();
    for (const field of controls(el)) edited.add(field);
  }

  function formFields(form: HTMLFormElement): HTMLElement[] {
    const fields: HTMLElement[] = [];
    const seen = new Set<HTMLElement>();
    const elements = formElementsGetter ? formElementsGetter.call(form) : form.elements;
    if (elements instanceof HTMLFormControlsCollection) {
      for (const item of Array.from(elements)) {
        if (item instanceof HTMLElement && !seen.has(item)) {
          seen.add(item);
          fields.push(item);
        }
      }
    }
    for (const el of edited) {
      if (!seen.has(el) && nodeContains.call(form, el)) {
        seen.add(el);
        fields.push(el);
      }
    }
    return fields;
  }

  function submitted(event: Event) {
    if (!hasRuntime()) {
      stop();
      return;
    }
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    // An app can cancel submission and fail to save later. Wait for its handlers
    // and keep the original draft until the field is reverted or removed.
    setTimeout(() => {
      if (!event.isTrusted || event.defaultPrevented || controller.signal.aborted || !isConnected(form)) return;
      let nativelyValid = true;
      try {
        nativelyValid = formCheckValidity ? formCheckValidity.call(form) : form.checkValidity();
      } catch {
        nativelyValid = true;
      }
      if (!nativelyValid) return;
      const fields = formFields(form);
      if (
        elementQuerySelector.call(form, ':invalid, [aria-invalid="true"]') ||
        fields.some(field => elementGetAttribute.call(field, "aria-invalid") === "true")
      ) {
        return;
      }
      for (const field of fields) {
        if (!edited.has(field)) continue;
        edited.delete(field);
        if (isConnected(field)) originals.set(field, signature(field));
      }
    }, 0);
  }

  function isCleanWithoutBaseline(el: HTMLElement, current: string | undefined): boolean {
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
      return el.checked === el.defaultChecked;
    }
    return current === EMPTY_FINGERPRINT;
  }

  // Only connected, interactive fields that still differ from their pre-edit baseline protect the tab.
  // SPAs routinely unmount edited controls on send, save, cancel, or route change.
  function hasPendingEdits(): boolean {
    let dirty = false;
    for (const el of edited) {
      if (!isConnected(el)) {
        edited.delete(el);
        continue;
      }
      const original = originals.get(el);
      const current = signature(el, original);
      if (original !== undefined) {
        if (current === original) {
          edited.delete(el);
          continue;
        }
      } else if (isCleanWithoutBaseline(el, current)) {
        edited.delete(el);
        continue;
      }
      if (!isInactive(el)) dirty = true;
    }
    return dirty;
  }

  // Frames ask the worker only after their first eligible interaction, so loading a page sends no messages.
  async function authorize() {
    if (active || authorizing) return;
    if (!hasRuntime()) {
      stop();
      return;
    }
    authorizing = true;
    let enabled = false;
    try {
      // Chrome can retain a registered script after the user revokes scripting alone.
      enabled = (await chrome.runtime.sendMessage("tabcurb-form-access")) === true;
    } catch {
      enabled = false;
    } finally {
      authorizing = false;
    }
    if (controller.signal.aborted) return;
    if (enabled) active = true;
    else stop();
  }

  const capture = { capture: true, signal: controller.signal };
  for (const name of ["focusin", "pointerdown", "beforeinput"]) window.addEventListener(name, remember, capture);
  window.addEventListener("input", changed, capture);
  window.addEventListener("submit", submitted, capture);
  // A document restored from the back/forward cache asks again on its next interaction.
  window.addEventListener("pagehide", () => { active = false; }, capture);
}

installObserver();
