/* Claude Firefox Bridge: content script, injected on demand. */
import { originOf } from "./lib/origin";
import { STOPPED_MESSAGE } from "./lib/stop";
import { uploadProblem, uploadSummary, type UploadFile } from "./lib/upload";

(() => {
  if (window.__claudeBridgeLoaded) return;
  window.__claudeBridgeLoaded = true;
  const overlay: ClaudeOverlay = window.__claudeOverlay || {
    wake() {}, glide() {}, ripple() {}, flashRegion() {}, toast() {}, hideForScreenshot() {}, isStopped: () => false, owns: () => false,
    async drag(_from, _to, steps, hooks) { await hooks.begin(); for (let i = 1; i <= steps; i++) await hooks.step(i, 0, 0); },
  };

  // Refs live only inside this content script. Nothing is written to the page's DOM, so a page can neither see
  // which elements Claude picked nor plant an element that answers to a ref.
  const refs = new Map<string, HTMLElement>(); // "r12" -> Element
  const refOf = new WeakMap<Element, string>(); // Element -> "r12"
  let refCounter = 0;
  let revocations = 0; // goes up when the user takes the permission back

  interface Target { ref?: string; x?: number; y?: number }
  interface Guarded { _expectHost?: string }
  interface ClickArgs extends Target, Guarded { button?: string; double?: boolean }
  interface DragArgs extends Guarded { from_ref?: string; from_x?: number; from_y?: number; to_ref?: string; to_x?: number; to_y?: number; steps?: number }

  // ---------------- element helpers ----------------
  function refFor(el: HTMLElement): string {
    let r = refOf.get(el);
    if (r && refs.get(r) === el) return r;
    r = `r${++refCounter}`;
    refOf.set(el, r);
    refs.set(r, el);
    return r;
  }

  function byRef(ref: unknown): HTMLElement {
    const key = String(ref).replace(/^\[|\]$/g, "");
    const el = refs.get(key);
    if (!el) throw new Error(`Unknown ref "${ref}". Call read_page or find again.`);
    if (!el.isConnected) throw new Error(`The element for ref "${ref}" is no longer on the page. Call read_page or find again.`);
    return el;
  }

  // Every element, including those inside open shadow roots.
  function* allElements(root: ParentNode): Generator<HTMLElement> {
    for (const el of root.querySelectorAll<HTMLElement>("*")) {
      yield el;
      if (el.shadowRoot) yield* allElements(el.shadowRoot);
    }
  }

  function isVisible(el: Element): boolean {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (parseFloat(cs.opacity) === 0) return false;
    return true;
  }

  const INTERACTIVE_SEL = [
    "a[href]", "a", "button", "input:not([type=hidden])", "select", "textarea", "summary",
    "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]", "[role=checkbox]",
    "[role=radio]", "[role=switch]", "[role=option]", "[role=combobox]", "[role=textbox]", "[role=searchbox]",
    "[contenteditable]:not([contenteditable=false])", "[onclick]",
  ].join(",");

  const isInteractive = (el: Element): boolean => el.matches(INTERACTIVE_SEL);

  function roleOf(el: HTMLElement): string {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0] ?? "";
    const tag = el.tagName.toLowerCase();
    switch (tag) {
      case "a": return el.hasAttribute("href") ? "link" : "a";
      case "button": return "button";
      case "select": return "combobox";
      case "textarea": return "textbox";
      case "img": return "img";
      case "summary": return "button";
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return `heading${tag[1]}`;
      case "input": {
        const t = ((el as HTMLInputElement).type || "text").toLowerCase();
        if (["button", "submit", "reset", "image"].includes(t)) return "button";
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "search") return "searchbox";
        if (t === "range") return "slider";
        return `textbox[${t}]`;
      }
      default:
        if (el.isContentEditable) return "textbox[editable]";
        return tag;
    }
  }

  const clean = (input: unknown, n = 80): string => {
    const s = String(input || "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  };

  function nameOf(el: HTMLElement): string {
    const field = el as HTMLInputElement;
    let n: string | null | undefined = el.getAttribute("aria-label");
    if (!n) {
      const lb = el.getAttribute("aria-labelledby");
      if (lb) n = lb.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ");
    }
    if (!n && !["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName)) n = el.innerText;
    if (!n && el.tagName === "INPUT" && ["button", "submit", "reset"].includes(field.type)) n = field.value;
    if (!n && field.labels && field.labels.length) n = field.labels[0]?.innerText;
    if (!n) n = el.getAttribute("placeholder");
    if (!n) n = el.getAttribute("title");
    if (!n) n = el.getAttribute("alt");
    return clean(n);
  }

  function valueOf(el: HTMLElement): string {
    const field = el as HTMLInputElement;
    if (el.tagName === "INPUT") {
      const t = (field.type || "").toLowerCase();
      if (t === "checkbox" || t === "radio") return field.checked ? "checked" : "unchecked";
      if (t === "password") return field.value ? "••••" : "";
      if (["button", "submit", "reset"].includes(t)) return "";
      return clean(field.value, 60);
    }
    if (el.tagName === "TEXTAREA") return clean(field.value, 60);
    if (el.tagName === "SELECT") return clean((el as HTMLSelectElement).selectedOptions[0]?.text || field.value, 60);
    const checked = el.getAttribute("aria-checked") || el.getAttribute("aria-selected");
    return checked ? `${el.hasAttribute("aria-checked") ? "checked" : "selected"}=${checked}` : "";
  }

  function center(el: Element): { x: number; y: number } {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }

  function line(el: HTMLElement, depth: number): string {
    const { x, y } = center(el);
    const v = valueOf(el);
    return `${"  ".repeat(depth)}[${refFor(el)}] ${roleOf(el)} "${nameOf(el)}"${v ? ` (${v})` : ""} @${x},${y}`;
  }

  function hasOwnText(el: Element): boolean {
    for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent?.trim()) return true;
    return false;
  }

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "SVG", "PATH"]);

  function childrenOf(el: HTMLElement): HTMLElement[] {
    const kids = [...el.children] as HTMLElement[];
    if (el.shadowRoot) kids.push(...(el.shadowRoot.children as HTMLCollectionOf<HTMLElement>));
    return kids;
  }

  // ---------------- commands ----------------
  function read_page({ filter = "interactive" }: { filter?: string }): string {
    const MAX = 1500;
    const out: string[] = [];
    let truncated = false;
    const walk = (el: HTMLElement, depth: number): void => {
      if (out.length >= MAX) { truncated = true; return; }
      if (SKIP_TAGS.has(el.tagName.toUpperCase())) return;
      let cs;
      try { cs = getComputedStyle(el); } catch { return; }
      if (cs.display === "none") return; // whole subtree hidden
      let include = false;
      if (isVisible(el)) {
        if (filter === "all") include = isInteractive(el) || hasOwnText(el) || /^(IMG|H[1-6]|VIDEO|IFRAME)$/.test(el.tagName);
        else include = isInteractive(el);
      }
      if (include) out.push(line(el, depth));
      // Don't descend into interactive leaves in "interactive" mode except containers like contenteditable/role=tab lists
      for (const c of childrenOf(el)) walk(c, include ? depth + 1 : depth);
    };
    if (document.body) walk(document.body, 0);
    const header = `${document.title} | ${location.href} | viewport ${innerWidth}x${innerHeight} scrollY ${Math.round(scrollY)}`;
    return [header, ...out, ...(truncated ? [`… truncated at ${MAX} lines`] : [])].join("\n");
  }

  function get_page_text({ max_chars = 20000 }: { max_chars?: number }): string {
    const t = (document.body?.innerText || "").replace(/[ \t\f\v ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
    return t.length > max_chars ? t.slice(0, max_chars) + `\n… [truncated, ${t.length} chars total]` : t;
  }

  function find({ query }: { query?: string }): string {
    const q = String(query || "").toLowerCase().trim();
    if (!q) throw new Error("Empty query.");
    const hits: HTMLElement[] = [];
    const attrs = ["aria-label", "placeholder", "title", "alt", "name", "value"];
    for (const el of allElements(document.body)) {
      if (SKIP_TAGS.has(el.tagName.toUpperCase())) continue;
      if (!isVisible(el)) continue;
      let matched = attrs.some((a) => (el.getAttribute(a) || "").toLowerCase().includes(q));
      if (!matched) {
        const txt = (el.innerText || "").toLowerCase();
        if (txt.includes(q)) {
          // keep the deepest match unless the element is interactive
          const childHas = ([...el.children] as HTMLElement[]).some((c) => (c.innerText || "").toLowerCase().includes(q));
          matched = isInteractive(el) || !childHas;
        }
      }
      if (matched) hits.push(el);
    }
    hits.sort((a, b) => Number(isInteractive(b)) - Number(isInteractive(a)));
    const lines = hits.slice(0, 50).map((el) => line(el, 0));
    if (!lines.length) return `No visible elements match "${query}".`;
    return lines.join("\n") + (hits.length > 50 ? `\n… ${hits.length - 50} more` : "");
  }

  function mouse(el: Element, type: string, x: number, y: number, button: number, extra: { detail?: number; buttons?: number; related?: Element | null } = {}): boolean {
    const isPointer = type.startsWith("pointer");
    const Ctor: typeof MouseEvent = isPointer && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
    const buttons = extra.buttons ?? (/down/.test(type) ? (button === 2 ? 2 : 1) : 0);
    const ev = new Ctor(type, {
      bubbles: !/enter|leave/.test(type), cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x + screenX, screenY: y + screenY,
      button, buttons, detail: extra.detail ?? 1, relatedTarget: extra.related ?? null,
      ...(isPointer ? { pointerId: 1, pointerType: "mouse", isPrimary: true } : {}),
    });
    return el.dispatchEvent(ev);
  }

  const NOT_THE_BAR = "That is Claude's own control bar (Stop / Resume). Only the user can use it.";

  function assertRunning(since = revocations): void {
    if (overlay.isStopped()) throw new Error(STOPPED_MESSAGE);
    if (revocations !== since) throw new Error("Stopped: the user took back the permission for this site. Ask them how to continue.");
  }

  function resolveTarget({ ref, x, y }: Target): { el: HTMLElement; x: number; y: number } {
    if (ref != null) {
      const el = byRef(ref);
      if (overlay.owns(el)) throw new Error(NOT_THE_BAR);
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const c = center(el);
      // If something overlays the element, still target the element itself.
      return { el, x: c.x, y: c.y };
    }
    if (x == null || y == null) throw new Error("click needs a ref or x,y.");
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    if (!el) throw new Error(`Nothing at ${x},${y} (outside viewport?).`);
    if (overlay.owns(el)) throw new Error(NOT_THE_BAR);
    return { el, x, y };
  }

  let lastHovered: WeakRef<HTMLElement> | null = null;

  function hoverTo(el: HTMLElement, x: number, y: number): void {
    const prev = lastHovered?.deref();
    if (prev && prev !== el && prev.isConnected) {
      for (const t of ["pointerout", "pointerleave", "mouseout", "mouseleave"]) mouse(prev, t, x, y, 0, { related: el });
    }
    const from = prev && prev !== el && prev.isConnected ? prev : null;
    for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter"]) mouse(el, t, x, y, 0, { related: from });
    for (const t of ["pointermove", "mousemove"]) mouse(el, t, x, y, 0);
    lastHovered = new WeakRef(el);
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  async function hover(t: { el: HTMLElement; x: number; y: number }): Promise<string> {
    hoverTo(t.el, t.x, t.y);
    await sleep(300);
    const under = document.elementFromPoint(t.x, t.y);
    const covered = under && under !== t.el && !t.el.contains(under) && !under.contains(t.el);
    const note = covered ? ` (note: ${roleOf(under as HTMLElement)} "${nameOf(under as HTMLElement)}" is now at that point, for example a menu that opened)` : "";
    return `hovered ${roleOf(t.el)} "${nameOf(t.el)}" at ${t.x},${t.y}${note}`;
  }

  function click(args: ClickArgs): string {
    const { el, x, y } = resolveTarget(args);
    // Links may lead only to web pages (or run the page's own javascript: handlers). mailto:, app links such as
    // calculator: or ms-settings:, and file: links are refused, so a click can't hand off to another program.
    const link = el.closest && el.closest("a[href], area[href]");
    if (link) {
      let proto = "";
      try { proto = new URL(link.getAttribute("href") ?? "", document.baseURI).protocol; } catch { proto = ""; }
      if (proto && !["http:", "https:", "javascript:"].includes(proto)) {
        throw new Error(`Only links to web pages can be clicked. This link uses "${proto}", which would open another program or a non-web page.`);
      }
    }
    const button = args.button === "right" ? 2 : 0;
    hoverTo(el, x, y);
    const one = (detail: number): void => {
      mouse(el, "pointerdown", x, y, button, { detail });
      const downOk = mouse(el, "mousedown", x, y, button, { detail });
      if (downOk && typeof el.focus === "function") {
        const f = el.closest("a,button,input,select,textarea,[tabindex],[contenteditable]") || el;
        try { (f as HTMLElement).focus({ preventScroll: true }); } catch { /* ignore */ }
      }
      mouse(el, "pointerup", x, y, button, { detail });
      mouse(el, "mouseup", x, y, button, { detail });
      if (button === 2) { mouse(el, "contextmenu", x, y, 2); return; }
      let handled = false;
      const onClick = () => { handled = true; };
      el.addEventListener("click", onClick, { once: true });
      mouse(el, "click", x, y, 0, { detail });
      el.removeEventListener("click", onClick);
      if (!handled && typeof el.click === "function") el.click();
    };
    one(1);
    if (args.double && button === 0) { one(2); mouse(el, "dblclick", x, y, 0, { detail: 2 }); }
    return `clicked ${roleOf(el)} "${nameOf(el)}" at ${x},${y}${args.double ? " (double)" : ""}${button === 2 ? " (right)" : ""}`;
  }

  // Fields Claude must never type into: passwords, payment details and one-time codes. Detected from the field's
  // type, autocomplete, masking, and its name, id, label, placeholder and ARIA text. Best effort: a page can still
  // disguise a field, so the skill also tells Claude to leave these to the user.
  const SENSITIVE_HINT = new RegExp([
    "\\bpass(word|wd|code|phrase)?\\b", "\\bpin\\b", "\\bcard ?(number|no|num)\\b", "\\bcc ?(number|num|csc|cvc|cvv|exp)",
    "\\bcvv2?\\b", "\\bcvc\\b", "\\bcsc\\b", "security ?code", "\\bexp(iry|iration)?( date| month| year)?\\b",
    "\\botp\\b", "one ?time ?(code|pass)", "verification ?code", "auth(entication)? ?code", "\\b2fa\\b", "\\bmfa\\b",
    "\\bssn\\b", "social security", "\\biban\\b", "routing ?number", "account ?number",
  ].join("|"), "i");

  function hintText(el: HTMLElement): string {
    const parts = ["name", "id", "autocomplete", "aria-label", "placeholder", "title"].map((a) => el.getAttribute(a) || "");
    try { const labels = (el as HTMLInputElement).labels; if (labels) for (const l of labels) parts.push(l.textContent || ""); } catch { /* not labelable */ }
    const lb = el.getAttribute("aria-labelledby");
    if (lb) for (const id of lb.split(/\s+/)) parts.push(((el.getRootNode() as Document | ShadowRoot).getElementById?.(id) || document.getElementById(id))?.textContent || "");
    // "cardNumber", "card_number" and "card-number" all become "card number"
    return parts.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.[\]]+/g, " ").slice(0, 2000);
  }

  function isSensitive(el: HTMLElement | null): boolean {
    if (!el || !el.getAttribute) return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (el.tagName === "INPUT" && type === "password") return true;
    if (/\bcc-|one-time-code|current-password|new-password/.test(ac)) return true;
    try {
      const masking = getComputedStyle(el).getPropertyValue("-webkit-text-security");
      if (masking && masking !== "none") return true; // a text field drawn as dots, like a password
    } catch { /* ignore */ }
    const editable = el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable ||
      (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color", "hidden"].includes(type));
    return editable && SENSITIVE_HINT.test(hintText(el));
  }

  function deepActive(): HTMLElement | null {
    let a = document.activeElement as HTMLElement | null;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement as HTMLElement;
    return a;
  }

  const nativeSetter = (el: HTMLElement): ((v: string) => void) =>
    Object.getOwnPropertyDescriptor(el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!;

  function keyInit(ch: string): KeyboardEventInit {
    let code = "";
    if (/^[a-z]$/i.test(ch)) code = `Key${ch.toUpperCase()}`;
    else if (/^[0-9]$/.test(ch)) code = `Digit${ch}`;
    else if (ch === " ") code = "Space";
    return { key: ch, code, bubbles: true, cancelable: true, composed: true };
  }

  function insertIntoField(el: HTMLElement, str: string): void {
    const field = el as HTMLInputElement;
    const set = nativeSetter(el);
    let start: number | null = null, end: number | null = null;
    try { start = field.selectionStart; end = field.selectionEnd; } catch { /* type without selection API */ }
    let v = field.value;
    if (start != null && end != null) v = v.slice(0, start) + str + v.slice(end);
    else v += str;
    set.call(el, v);
    if (start != null) { try { field.setSelectionRange(start + str.length, start + str.length); } catch { /* ignore */ } }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: str }));
  }

  function type({ text, ref }: { text: string; ref?: string }): string {
    const el = ref != null ? byRef(ref) : deepActive();
    if (el && ref != null) { el.scrollIntoView({ block: "center", behavior: "instant" }); el.focus(); }
    if (isSensitive(el)) throw new Error("Typing into password/payment fields is disabled.");
    const isField = !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "file", "image"].includes((el as HTMLInputElement).type)));
    const editable = !!el && el.isContentEditable;
    if (!el || (!isField && !editable)) throw new Error(`Focused element is not editable (${el ? roleOf(el) : "none"}). Click a field first or pass a ref.`);
    for (const ch of String(text)) {
      const init = ch === "\n" ? { key: "Enter", code: "Enter", bubbles: true, cancelable: true, composed: true } : keyInit(ch);
      const ok = el.dispatchEvent(new KeyboardEvent("keydown", init));
      if (ok) el.dispatchEvent(new KeyboardEvent("keypress", init));
      if (ok) {
        if (isField) {
          if (ch === "\n" && el.tagName !== "TEXTAREA") { /* newline in single-line input: ignore */ }
          else insertIntoField(el, ch);
        } else {
          document.execCommand("insertText", false, ch);
        }
      }
      el.dispatchEvent(new KeyboardEvent("keyup", init));
    }
    if (isField) el.dispatchEvent(new Event("change", { bubbles: true }));
    return `typed ${String(text).length} chars into ${roleOf(el)} "${nameOf(el)}"`;
  }

  const KEY_ALIASES: Record<string, string> = {
    enter: "Enter", return: "Enter", tab: "Tab", escape: "Escape", esc: "Escape", backspace: "Backspace",
    delete: "Delete", del: "Delete", space: " ", arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft",
    arrowright: "ArrowRight", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
    home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown",
  };

  function focusables(): HTMLElement[] {
    return [...document.querySelectorAll<HTMLElement & { disabled?: boolean }>("a[href],button,input:not([type=hidden]),select,textarea,[tabindex],[contenteditable]:not([contenteditable=false]),summary")]
      .filter((e) => !e.disabled && e.tabIndex >= 0 && isVisible(e));
  }

  function pressOne(combo: string): string {
    const parts = combo.split("+").filter(Boolean);
    const keyName = parts.pop() || "";
    const mods = parts.map((p: string) => p.toLowerCase());
    const ctrlKey = mods.includes("ctrl") || mods.includes("control");
    const shiftKey = mods.includes("shift");
    const altKey = mods.includes("alt");
    const metaKey = mods.includes("meta") || mods.includes("cmd") || mods.includes("win");
    const key = KEY_ALIASES[keyName.toLowerCase()] || (keyName.length === 1 ? keyName : keyName.charAt(0).toUpperCase() + keyName.slice(1));
    const el = deepActive() || document.body;
    // No key at all (not even shortcuts like ctrl+v) reaches a password, payment or one-time-code field.
    if (isSensitive(el)) throw new Error("Keys can't be sent while a password, payment or one-time-code field is focused. Ask the user to fill it in.");
    const code = key === " " ? "Space" : key.length === 1 ? (/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /[0-9]/.test(key) ? `Digit${key}` : "") : key;
    const init = { key, code, ctrlKey, shiftKey, altKey, metaKey, bubbles: true, cancelable: true, composed: true };
    if (key === "Enter") Object.assign(init, { keyCode: 13, which: 13 });
    const ok = el.dispatchEvent(new KeyboardEvent("keydown", init));
    const printable = key.length === 1 || key === "Enter";
    let pressOk = ok;
    if (ok && printable && !ctrlKey && !metaKey) pressOk = el.dispatchEvent(new KeyboardEvent("keypress", init));

    const isField = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    const input = el as HTMLInputElement;
    if (ok && pressOk) {
      if (key === "Enter") {
        if (el.tagName === "TEXTAREA") insertIntoField(el, "\n");
        else if (el.tagName === "INPUT" && input.form) {
          if (typeof input.form.requestSubmit === "function") input.form.requestSubmit(); else input.form.submit();
        } else if (el.matches && el.matches("a[href],button,[role=button],[role=link],summary")) el.click();
      } else if (key === "Tab") {
        const list = focusables();
        const i = list.indexOf(el);
        const next = list[(i + (shiftKey ? -1 : 1) + list.length) % list.length];
        if (next) next.focus();
      } else if (key.toLowerCase() === "a" && (ctrlKey || metaKey)) {
        if (isField && typeof input.select === "function") input.select();
        else if (el.isContentEditable) document.execCommand("selectAll");
        else getSelection()?.selectAllChildren(document.body);
      } else if (key === "Backspace" && isField) {
        const set = nativeSetter(el);
        let s: number | null = null, e2: number | null = null;
        try { s = input.selectionStart; e2 = input.selectionEnd; } catch { /* ignore */ }
        if (s != null) {
          const from = s === e2 ? Math.max(0, s - 1) : s;
          set.call(el, input.value.slice(0, from) + input.value.slice(e2 ?? undefined));
          input.setSelectionRange(from, from);
        } else set.call(el, input.value.slice(0, -1));
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      } else if (key === "Backspace" && el.isContentEditable) {
        document.execCommand("delete");
      } else if (key.length === 1 && !ctrlKey && !metaKey && !altKey && isField) {
        insertIntoField(el, key);
      } else if (!isField && !el.isContentEditable) {
        const scrolls: Record<string, number> = { PageDown: innerHeight * 0.9, PageUp: -innerHeight * 0.9, " ": shiftKey ? -innerHeight * 0.9 : innerHeight * 0.9, ArrowDown: 40, ArrowUp: -40 };
        if (key === "Home") scrollTo({ top: 0, behavior: "instant" });
        else if (key === "End") scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        else if (scrolls[key] && el === document.body) scrollBy({ top: scrolls[key]!, behavior: "instant" });
      }
    }
    el.dispatchEvent(new KeyboardEvent("keyup", init));
    return combo;
  }

  function key({ keys }: { keys: string }): string {
    const list = String(keys).trim().split(/\s+/).filter(Boolean);
    if (!list.length) throw new Error("No keys given.");
    const done = list.map(pressOne);
    const a = deepActive();
    return `pressed ${done.join(" ")}; focus now ${a ? `${roleOf(a)} "${nameOf(a)}"` : "none"}`;
  }

  function scrollableAncestor(el: HTMLElement): HTMLElement | null {
    for (let e: HTMLElement | null = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight;
      const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && e.scrollWidth > e.clientWidth;
      if (canY || canX) return e;
    }
    return null;
  }

  function scroll({ direction, amount = 3, x, y }: { direction: string; amount?: number; x?: number; y?: number }): string {
    const px = Number(amount) * 100;
    const dx = direction === "left" ? -px : direction === "right" ? px : 0;
    const dy = direction === "up" ? -px : direction === "down" ? px : 0;
    let target: HTMLElement | null = null;
    if (x != null && y != null) {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      target = el && scrollableAncestor(el);
    }
    if (target) {
      target.scrollBy({ left: dx, top: dy, behavior: "instant" });
      return `scrolled element ${roleOf(target)} by ${dx},${dy}; now at ${Math.round(target.scrollLeft)},${Math.round(target.scrollTop)}`;
    }
    window.scrollBy({ left: dx, top: dy, behavior: "instant" });
    return `scrolled window by ${dx},${dy}; now scrollY ${Math.round(scrollY)} of ${document.documentElement.scrollHeight - innerHeight}`;
  }

  function form_input({ ref, value }: { ref: string; value: string | number | boolean }): string {
    const el = byRef(ref);
    const select = el as HTMLSelectElement;
    const box = el as HTMLInputElement;
    if (isSensitive(el)) throw new Error("Typing into password/payment fields is disabled.");
    if (el.tagName === "SELECT") {
      const v = String(value);
      const opt = [...select.options].find((o) => o.value === v) || [...select.options].find((o) => o.text.trim().toLowerCase() === v.toLowerCase());
      if (!opt) throw new Error(`No option "${v}". Options: ${[...select.options].map((o) => o.text.trim() || o.value).slice(0, 30).join(" | ")}`);
      select.value = opt.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return `selected "${opt.text.trim()}"`;
    }
    const isCheck = el.tagName === "INPUT" && (box.type === "checkbox" || box.type === "radio");
    const isAriaCheck = /^(checkbox|radio|switch)$/.test(el.getAttribute("role") || "");
    if (isCheck || isAriaCheck) {
      const want = !(value === false || value === 0 || /^(false|0|off|no|unchecked)$/i.test(String(value)));
      const cur = isCheck ? box.checked : el.getAttribute("aria-checked") === "true";
      if (cur !== want) el.click(); // click toggles state and fires input/change natively
      if (isCheck && box.checked !== want) {
        box.checked = want;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return `${roleOf(el)} now ${isCheck ? (box.checked ? "checked" : "unchecked") : el.getAttribute("aria-checked")}`;
    }
    throw new Error(`form_input supports select, checkbox and radio; got ${roleOf(el)}. Use type for text fields.`);
  }

  function fileInput(ref: string, count: number): HTMLInputElement {
    const el = byRef(ref) as HTMLInputElement;
    const problem = uploadProblem({ tag: el.tagName, type: (el.type || "").toLowerCase(), disabled: el.disabled, multiple: el.multiple }, count);
    if (problem) throw new Error(problem);
    return el;
  }

  // The files are built with the page's own constructors, so the page sees ordinary File objects, as after a real pick.
  function setFiles({ ref, files }: { ref: string; files: UploadFile[] }): string {
    const el = fileInput(ref, files.length);
    const dt = new window.DataTransfer();
    for (const f of files) dt.items.add(new window.File([f.bytes], f.name, { type: f.type }));
    el.files = dt.files;
    for (const type of ["input", "change"]) el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
    return uploadSummary(nameOf(el), files);
  }

  function refPoint(ref: string): { x: number; y: number } {
    const el = byRef(ref);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return center(el);
  }

  // The background records the tab's origin (scheme, host, port) when the command starts. If the page moved elsewhere
  // while the cursor glided, input would land on a site Claude never chose, so nothing is done. Only an absent value
  // skips the check; an empty one matches no page.
  function assertHost(cmd: string, expected: string | undefined): void {
    if (expected === undefined) return;
    const now = originOf(location.href) ?? location.origin;
    if (now === expected) return;
    throw new Error(`Stopped: the tab moved from ${expected || "an unknown page"} to ${now} during ${cmd}. Nothing was done. Take a screenshot or read_page, then retry.`);
  }

  const frame = (): Promise<void> => new Promise((resolve) => {
    const guard = setTimeout(resolve, 60);
    requestAnimationFrame(() => { clearTimeout(guard); resolve(); });
  });

  function dragEvent(el: Element, type: string, x: number, y: number, dt: DataTransfer): boolean {
    return el.dispatchEvent(new DragEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x + screenX, screenY: y + screenY, dataTransfer: dt,
    }));
  }

  interface End { el: HTMLElement; x: number; y: number; byRef: boolean }

  function dragEnd(ref: string | undefined, x: number | undefined, y: number | undefined): End {
    const t = resolveTarget({ ref, x, y });
    if (t.el.tagName === "IFRAME") throw new Error("Dragging across frames isn't supported.");
    return { ...t, byRef: ref != null };
  }

  // Scrolling the second end into view can move the first, so both are re-read before use.
  function dragEnds(a: DragArgs): { from: End; to: End } {
    const from = dragEnd(a.from_ref, a.from_x, a.from_y);
    const to = dragEnd(a.to_ref, a.to_x, a.to_y);
    for (const e of [from, to]) if (e.byRef) Object.assign(e, center(e.el));
    for (const e of [from, to]) if (e.x < 0 || e.y < 0 || e.x > innerWidth || e.y > innerHeight) throw new Error("The start and end of the drag don't fit in the viewport together. Scroll so both are visible, or use a smaller drag.");
    return { from, to };
  }

  async function drag(a: DragArgs): Promise<string> {
    const since = revocations;
    const { from, to } = dragEnds(a);
    if (isSensitive(from.el)) throw new Error("Dragging out of password/payment fields is disabled.");
    const steps = a.steps ?? 10;
    const source = from.el.closest<HTMLElement>('[draggable="true"], a[href], img');
    const dt = new window.DataTransfer();
    let html5 = false, accepted = false;
    let last: Element = from.el;
    const move = (target: Element, x: number, y: number): void => {
      mouse(target, "pointermove", x, y, 0, { buttons: 1, detail: 0 });
      mouse(target, "mousemove", x, y, 0, { buttons: 1, detail: 0 });
    };
    await overlay.drag(from, to, steps, {
      begin() {
        assertRunning(since);
        assertHost("drag", a._expectHost);
        hoverTo(from.el, from.x, from.y);
        mouse(from.el, "pointerdown", from.x, from.y, 0);
        const downOk = mouse(from.el, "mousedown", from.x, from.y, 0);
        if (downOk && typeof from.el.focus === "function") { try { from.el.focus({ preventScroll: true }); } catch { /* ignore */ } }
        html5 = !!source && downOk && dragEvent(source, "dragstart", from.x, from.y, dt);
      },
      async step(_i, px, py) {
        assertRunning(since);
        const t = document.elementFromPoint(px, py);
        if (!t || overlay.owns(t)) return;
        move(t, px, py);
        if (html5 && source) {
          dragEvent(source, "drag", px, py, dt);
          if (t !== last) { dragEvent(last, "dragleave", px, py, dt); dragEvent(t, "dragenter", px, py, dt); }
          accepted = !dragEvent(t, "dragover", px, py, dt);
        }
        last = t;
        await frame();
      },
    });
    assertRunning(since);
    const target = document.elementFromPoint(to.x, to.y) ?? last;
    if (html5 && source) {
      if (accepted) dragEvent(target, "drop", to.x, to.y, dt);
      dragEvent(source, "dragend", to.x, to.y, dt);
    }
    mouse(target, "pointerup", to.x, to.y, 0);
    mouse(target, "mouseup", to.x, to.y, 0);
    const drop = html5 ? `HTML5 drag: yes, drop accepted: ${accepted ? "yes" : "no"}` : "HTML5 drag: no";
    return `dragged ${roleOf(from.el)} "${nameOf(from.el)}" from ${from.x},${from.y} to ${to.x},${to.y} (${drop})`;
  }

  async function act<A extends Guarded, R>(cmd: string, fn: (args: A) => R, args: A, point: { x: number; y: number } | null, { rippleAt = false } = {}): Promise<R> {
    const since = revocations;
    try {
      if (point) await overlay.glide(point.x, point.y); else overlay.wake();
    } catch { /* cosmetic only */ }
    assertRunning(since);
    assertHost(cmd, args._expectHost);
    const result = fn(args);
    if (point && rippleAt) { try { overlay.ripple(point.x, point.y); } catch { /* cosmetic only */ } }
    return result;
  }

  const handlers = {
    viewport: async () => {
      try { await overlay.hideForScreenshot(); } catch { /* cosmetic only */ }
      return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX, scrollY };
    },
    flash_region: (a: { x: number; y: number; width: number; height: number }) => { try { overlay.flashRegion(a); } catch { /* cosmetic only */ } return true; },
    revoked: () => { revocations++; return true; },
    toast: (a: { text: string }) => { try { overlay.toast(a.text); } catch { /* cosmetic only */ } return true; },
    read_page, get_page_text, find,
    click: (a: ClickArgs) => act("click", click, a, resolveTarget(a), { rippleAt: true }),
    hover: (a: Target & Guarded) => { const t = resolveTarget(a); return act("hover", () => hover(t), a, t); },
    drag,
    type: (a: { text: string; ref?: string } & Guarded) => {
      const el = a.ref != null ? null : deepActive();
      return act("type", type, a, a.ref != null ? refPoint(a.ref) : el && el !== document.body ? center(el) : null);
    },
    form_input: (a: Parameters<typeof form_input>[0] & Guarded) => act("form_input", form_input, a, refPoint(a.ref), { rippleAt: true }),
    file_upload: (a: Parameters<typeof setFiles>[0] & Guarded) => { fileInput(a.ref, a.files.length); return act("file_upload", setFiles, a, refPoint(a.ref), { rippleAt: true }); },
    scroll: (a: Parameters<typeof scroll>[0] & Guarded) => act("scroll", scroll, a, a.x != null && a.y != null ? { x: a.x, y: a.y } : null),
    key: (a: { keys: string } & Guarded) => act("key", key, a, null),
  };
  const READS: ReadonlySet<string> = new Set(["viewport", "read_page", "get_page_text", "find"]);
  // The caller (background.ts) sends each command the arguments its tool schema allows.
  const handlerTable: Record<string, (a: never) => unknown> = handlers;

  browser.runtime.onMessage.addListener(async (msg: { __claude?: boolean; cmd: string; args?: unknown } | undefined) => {
    if (!msg || !msg.__claude) return undefined;
    try {
      const fn = Object.hasOwn(handlerTable, msg.cmd) ? handlerTable[msg.cmd] : null;
      if (!fn) throw new Error(`Unknown page command ${msg.cmd}`);
      if (READS.has(msg.cmd)) assertHost(msg.cmd, (msg.args as Guarded | undefined)?._expectHost);
      return { ok: true, result: await fn((msg.args || {}) as never) };
    } catch (e) {
      return { ok: false, error: (e as Error)?.message || String(e) };
    }
  });
})();
