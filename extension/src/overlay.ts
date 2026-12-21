// Visual agent cursor, like Claude in Chrome. Lives in a closed shadow root with pointer-events:none, so it is
// invisible to elementFromPoint, read_page and page scripts. Styled only through el.style and el.animate(), because
// Firefox applies the page's CSP to <style> tags a content script injects (e.g. DuckDuckGo's default-src 'none').
import { siteName } from "./lib/origin";
import { DARK, KEY_ICON, LIGHT } from "./lib/theme";

(() => {
  if (window.__claudeOverlay) return;

  const IDLE_MS = 6000;
  const BAR_PRESS_GAP_MS = 1000;
  const EASE_OUT = "cubic-bezier(.2,0,0,1)";
  const SANS = 'system-ui,-apple-system,"Segoe UI",sans-serif';
  const SHADOW = "0 1px 2px rgba(0,0,0,.08),0 4px 14px rgba(0,0,0,.1)";
  const ASK_ARM_MS = 600;
  const MAX_MOVE_MS = 1100;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let hiddenUntil = 0;
  let stopped = false;
  let asking: string | null = null; // the site the open question is about
  let askOwn = false; // the question covers all of Claude's own tabs, not only this one
  let askOther = false; // the question is about another tab
  let askShownAt = 0;
  let until = 0;
  let host: HTMLElement | undefined;
  let wrap: HTMLElement | undefined;
  let root: ShadowRoot | undefined;
  let bar: HTMLElement | undefined;
  let barDrawn = "";
  let collapsed = false;
  let barShown = false;
  let barTimer: ReturnType<typeof setTimeout> | undefined;
  let cursor!: HTMLElement;
  let arrow!: HTMLElement;
  let ring!: HTMLElement;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let pos = { x: innerWidth / 2, y: innerHeight / 2 };

  type Styles = Record<string, string>;
  const css = <T extends HTMLElement>(el: T, props: Styles): T => { for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, "important"); return el; };
  const make = (parent: Node, tag: string, props: Styles): HTMLElement => parent.appendChild(css(document.createElement(tag), props));
  const svgIcon = (parent: Node, size: [number, number], viewBox: string, d: string, props: Styles): void => {
    const NS = "http://www.w3.org/2000/svg";
    const svg = parent.appendChild(document.createElementNS(NS, "svg"));
    for (const [k, v] of Object.entries({ width: size[0], height: size[1], viewBox, "aria-hidden": "true" })) svg.setAttribute(k, String(v));
    css(svg as unknown as HTMLElement, { display: "block", flex: "none", "stroke-linecap": "round", "stroke-linejoin": "round", ...props });
    svg.appendChild(document.createElementNS(NS, "path")).setAttribute("d", d);
  };
  const keyIcon = (parent: Node, size: number, color: string): void => svgIcon(parent, [size, size], "0 0 24 24", KEY_ICON, { fill: "none", stroke: color, "stroke-width": "1.75" });
  // Firefox's Xray wrappers stop page-side code (element.animate) from reading add-on objects, so the keyframes and
  // options are cloned into the page first; without this every animation silently threw. Chromium has no cloneInto.
  const toPage = <T,>(v: T): T => (typeof cloneInto === "function" ? cloneInto(v, window) : v);
  const play = (el: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions): Animation | null => {
    try { return el.animate(toPage(frames), toPage(opts)); } catch { return null; }
  };

  const dark = matchMedia("(prefers-color-scheme: dark)");
  function applyTheme(): void {
    if (host) css(host, Object.fromEntries(Object.entries(dark.matches ? DARK : LIGHT).map(([k, v]) => [`--${k}`, v])));
  }
  dark.addEventListener("change", applyTheme);

  function mount(): HTMLElement {
    if (host && host.isConnected && wrap) return wrap;
    host = css(document.createElement("div"), {
      all: "initial", position: "fixed", inset: "0", "z-index": "2147483647", "pointer-events": "none",
    });
    applyTheme();
    root = host.attachShadow({ mode: "closed" });
    const layer = make(root, "div", { position: "fixed", inset: "0", opacity: "0", transition: reduced ? "none" : "opacity .2s ease" });
    wrap = layer;

    ring = make(layer, "div", {
      position: "fixed", left: "0", top: "0", width: "34px", height: "34px", margin: "-17px 0 0 -17px",
      border: "2px solid var(--accent)", "border-radius": "50%", opacity: "0", "box-sizing": "border-box",
    });

    cursor = make(layer, "div", { position: "fixed", left: "0", top: "0", "will-change": "transform" });
    arrow = make(cursor, "div", { width: "20px", height: "22px", "transform-origin": "2px 1.5px" });
    svgIcon(arrow, [20, 22], "0 0 20 22", "M2 1.5v17l4.6-4.2 3 6.3 2.8-1.3-2.9-6.1H16z", { fill: "var(--ink)", stroke: "var(--bg)", "stroke-width": "1.5" });
    const tag = make(cursor, "div", {
      position: "absolute", left: "14px", top: "20px", padding: "5px 8px", "border-radius": "6px", background: "var(--ink)", color: "var(--bg)",
      border: "1px solid var(--bg)", font: `500 12px/1 ${SANS}`, "white-space": "nowrap",
    });
    tag.textContent = "Claude";

    place(pos.x, pos.y);
    document.documentElement.appendChild(host);
    return layer;
  }

  function place(x: number, y: number): void {
    pos = { x, y };
    cursor.style.setProperty("transform", `translate(${x - 2}px,${y - 1.5}px)`, "important");
  }

  // Human-ish pointer motion: duration grows with distance, the path bows along a random arc,
  // speed follows a minimum-jerk curve, and it overshoots a few px before settling.
  const minJerk = (t: number): number => t * t * t * (10 - 15 * t + 6 * t * t);
  const rand = (a: number, b: number): number => a + Math.random() * (b - a);

  let motionId = 0;

  // rAF is paused in background tabs and minimized windows, so a timeout guarantees the real action still runs.
  function animate(duration: number, step: (t: number) => void, id: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t0 = performance.now();
      const guard = setTimeout(resolve, duration + 250);
      const frame = (now: number) => {
        if (id !== motionId) { clearTimeout(guard); return resolve(); }
        const t = Math.min(1, (now - t0) / duration);
        step(t);
        if (t < 1) requestAnimationFrame(frame); else { clearTimeout(guard); resolve(); }
      };
      requestAnimationFrame(frame);
    });
  }

  async function moveHuman(x: number, y: number): Promise<void> {
    const id = ++motionId;
    const from = { ...pos };
    const dx = x - from.x, dy = y - from.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 2) return place(x, y);
    const nx = -dy / dist, ny = dx / dist;
    const bow = dist * rand(0.08, 0.22) * (Math.random() < 0.5 ? -1 : 1);
    const ctrl = { x: from.x + dx * rand(0.35, 0.6) + nx * bow, y: from.y + dy * rand(0.35, 0.6) + ny * bow };
    const over = Math.min(8, dist * 0.03);
    const end = { x: x + (dx / dist) * over, y: y + (dy / dist) * over };
    const duration = Math.min(MAX_MOVE_MS, 260 + dist * 0.55) * rand(0.9, 1.1);
    await animate(duration, (t) => {
      const e = minJerk(t), u = 1 - e;
      place(u * u * from.x + 2 * u * e * ctrl.x + e * e * end.x, u * u * from.y + 2 * u * e * ctrl.y + e * e * end.y);
    }, id);
    if (over > 0.5) {
      const o = { ...pos };
      await animate(140, (t) => { const e = minJerk(t); place(o.x + (x - o.x) * e, o.y + (y - o.y) * e); }, id);
    }
    if (id === motionId) place(x, y);
  }

  function wake(): void {
    const layer = mount();
    if (performance.now() >= hiddenUntil) layer.style.setProperty("visibility", "visible", "important");
    layer.style.setProperty("opacity", "1", "important");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => layer.style.setProperty("opacity", "0", "important"), IDLE_MS);
  }

  async function glide(x: number, y: number): Promise<void> {
    wake();
    if (reduced || document.hidden) return place(x, y);
    await moveHuman(x, y);
    await new Promise((r) => setTimeout(r, rand(40, 90)));
  }

  function ripple(x: number, y: number): void {
    ring.style.setProperty("transform", `translate(${x}px,${y}px)`, "important");
    play(ring, [{ opacity: 1, scale: 0.3 }, { opacity: 0, scale: 1.4 }], { duration: reduced ? 1 : 320, easing: "ease-out" });
    play(arrow, [{ scale: 1 }, { scale: 0.82 }, { scale: 1 }], { duration: reduced ? 1 : 220, easing: "ease-out" });
  }

  function pathLine(layer: HTMLElement, from: Point, to: Point): SVGElement {
    const NS = "http://www.w3.org/2000/svg";
    const svg = layer.appendChild(document.createElementNS(NS, "svg"));
    css(svg as unknown as HTMLElement, { position: "fixed", inset: "0", width: "100%", height: "100%", overflow: "visible" });
    const line = svg.appendChild(document.createElementNS(NS, "line"));
    for (const [k, v] of Object.entries({ x1: from.x, y1: from.y, x2: to.x, y2: to.y })) line.setAttribute(k, String(v));
    css(line as unknown as HTMLElement, { stroke: "var(--accent)", "stroke-width": "2", "stroke-dasharray": "6 6", "stroke-linecap": "round" });
    return svg;
  }

  // Glides to `from`, holds the pointer pressed while it moves to `to` in `steps` moves, then releases with a
  // ripple. `begin` runs once the pointer is pressed, before the first move (it may throw to cancel); `step`
  // runs after each move so the page sees the motion over time.
  async function drag(from: Point, to: Point, steps: number, hooks: DragHooks): Promise<void> {
    await glide(from.x, from.y);
    const layer = mount();
    const press = play(arrow, [{ scale: 1 }, { scale: 0.82 }], { duration: 120, fill: "forwards", easing: "ease-out" });
    const release = (): void => { press?.cancel(); };
    let trail: SVGElement | undefined;
    try {
      await hooks.begin();
      trail = pathLine(layer, from, to);
      for (let i = 1; i <= steps; i++) {
        const t = minJerk(i / steps);
        const x = from.x + (to.x - from.x) * t, y = from.y + (to.y - from.y) * t;
        place(x, y);
        await hooks.step(i, x, y);
      }
    } catch (e) {
      release();
      trail?.remove();
      throw e;
    }
    release();
    ripple(to.x, to.y);
    if (trail) {
      const gone = trail;
      const fade = play(gone as unknown as HTMLElement, [{ opacity: 1 }, { opacity: 0 }], { duration: reduced ? 1 : 600, fill: "forwards" });
      if (fade) fade.onfinish = () => gone.remove(); else gone.remove();
    }
  }

  function flashRegion(r: { x: number; y: number; width: number; height: number }): void {
    wake();
    hiddenUntil = 0;
    clearTimeout(hideTimer);
    wrap?.style.setProperty("visibility", "visible", "important");
    const box = make(mount(), "div", {
      position: "fixed", left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px`,
      outline: "2px solid var(--accent)", "outline-offset": "0", "box-sizing": "border-box",
    });
    const fade = play(box, [{ opacity: 1 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], { duration: reduced ? 1 : 400, fill: "forwards" });
    if (fade) fade.onfinish = () => box.remove(); else box.remove();
  }

  // textContent only: the text can come from the page.
  function toast(text: string): void {
    wake();
    const box = make(mount(), "div", {
      position: "fixed", right: "16px", top: "16px", "max-width": "280px", padding: "10px 13px", "border-radius": "10px", "box-sizing": "border-box",
      background: "var(--bg)", color: "var(--ink)", border: "1px solid var(--line)", font: `400 13px/1.45 ${SANS}`, "box-shadow": SHADOW, "overflow-wrap": "anywhere",
    });
    box.setAttribute("role", "status");
    box.textContent = text;
    const fade = play(box, reduced ? [{ opacity: 1 }, { opacity: 1 }] : [{ opacity: 0, transform: "translateY(-4px)" }, { opacity: 1, transform: "none", offset: 0.05 }, { opacity: 1, offset: 0.95 }, { opacity: 0 }],
      { duration: 3200, fill: "forwards" });
    if (fade) fade.onfinish = () => box.remove(); else setTimeout(() => box.remove(), 3200);
  }

  // The bar and the permission prompt. Only this panel takes pointer events. Only a real click (isTrusted) counts:
  // Claude's own events, dispatched from the content script, are never trusted.
  // Stop turns into Resume in the same place, so a double-click would undo itself without the gap. The permission
  // question ignores clicks for a moment after it appears, so a click meant for the page can't answer it.
  let lastPress = 0;
  const trusted = (e: MouseEvent): boolean => {
    if (!e.isTrusted || e.timeStamp - lastPress < BAR_PRESS_GAP_MS) return false;
    lastPress = e.timeStamp;
    return true;
  };
  const answer = (allow: boolean) => (e: MouseEvent): void => {
    if (!asking || performance.now() - askShownAt < ASK_ARM_MS || !trusted(e)) return;
    browser.runtime.sendMessage({ type: "ask_answer", site: asking, allow }).catch(() => {});
  };
  const control = (action: "stop" | "resume") => (e: MouseEvent): void => {
    if (trusted(e)) browser.runtime.sendMessage({ type: "control", action }).catch(() => {});
  };
  const collapse = (next: boolean) => (e: MouseEvent): void => {
    if (!e.isTrusted) return;
    collapsed = next;
    renderBar();
  };

  function button(parent: Node, label: string, main: boolean, onClick: (e: MouseEvent) => void, props: Styles = {}): HTMLElement {
    const rest = main ? "var(--accent)" : "var(--strong)";
    const b = make(parent, "button", {
      all: "unset", "box-sizing": "border-box", display: "flex", "align-items": "center", "justify-content": "center", cursor: "pointer", height: "36px", padding: "0 14px",
      "border-radius": "8px", border: `1px solid ${rest}`, background: main ? "var(--accent)" : "transparent", color: main ? "var(--on-accent)" : "var(--ink)", font: `500 14px/1 ${SANS}`, ...props,
    });
    b.setAttribute("type", "button");
    b.tabIndex = 0;
    if (label) b.textContent = label;
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", onClick);
    b.addEventListener("focus", () => { if (b.matches(":focus-visible")) css(b, { outline: "2px solid var(--accent)", "outline-offset": "2px" }); });
    b.addEventListener("blur", () => css(b, { outline: "none" }));
    if (!props.border) {
      b.addEventListener("mouseenter", () => css(b, { "border-color": "var(--ink)" }));
      b.addEventListener("mouseleave", () => css(b, { "border-color": rest }));
    }
    return b;
  }

  const ICON_BUTTON: Styles = { width: "30px", height: "30px", padding: "0", border: "1px solid transparent", color: "var(--muted)" };

  function mountBar(): HTMLElement {
    if (bar && bar.isConnected) return bar;
    mount();
    barDrawn = "";
    bar = make(root!, "div", {
      position: "fixed", left: "50%", bottom: "16px", transform: "translateX(-50%)", display: "none", "pointer-events": "auto", "user-select": "none",
      "box-sizing": "border-box", "max-width": "calc(100vw - 24px)", background: "var(--bg)", color: "var(--ink)", border: "1px solid var(--line)",
      "box-shadow": SHADOW, font: `400 14px/1.45 ${SANS}`,
    });
    return bar;
  }

  const stopMark = (parent: Node): void => void make(parent, "span", { width: "9px", height: "9px", "border-radius": "2px", background: "var(--bad)", flex: "none" });

  // Every text goes in as textContent; the site is the only part that comes from the page.
  function drawPrompt(el: HTMLElement, site: string): void {
    css(el, { width: "470px", padding: "16px", "border-radius": "12px" });
    el.setAttribute("role", "alertdialog");
    el.setAttribute("aria-labelledby", "title");
    el.setAttribute("aria-describedby", "scope");
    const title = make(el, "div", { display: "flex", "align-items": "center", gap: "9px", font: `600 16px/1.35 ${SANS}` });
    keyIcon(title, 20, "var(--ink)");
    const name = make(title, "span", { "min-width": "0", "overflow-wrap": "anywhere" });
    name.id = "title";
    name.setAttribute("role", "alert");
    name.textContent = `Allow Claude on ${siteName(site)}?`;
    const scope = make(el, "div", { color: "var(--muted)", font: `400 13px/1.45 ${SANS}`, margin: "5px 0 14px" });
    scope.id = "scope";
    scope.textContent = askOwn ? "Allow covers reading and acting on this site in tabs Claude opened, until Firefox closes." : askOther ? "Allow covers reading and acting in your other tab on this site, until it moves to another site." : "Allow covers reading and acting in this tab, until it moves to another site.";
    const pair = make(el, "div", { display: "grid", "grid-template-columns": "1fr 1fr", gap: "8px" });
    button(pair, "Don't allow", false, answer(false));
    button(pair, "Allow", true, answer(true));
  }

  function drawBar(el: HTMLElement, mode: "stopped" | "active"): void {
    el.setAttribute("role", "region");
    el.setAttribute("aria-label", "Latchkey");
    el.removeAttribute("aria-labelledby");
    el.removeAttribute("aria-describedby");
    css(el, { width: "max-content", padding: collapsed ? "3px" : "7px 7px 7px 13px", "border-radius": "10px" });
    const row = make(el, "div", { display: "flex", "align-items": "center", gap: "10px", "white-space": "nowrap" });
    if (collapsed) {
      const open = button(row, "", false, collapse(false), ICON_BUTTON);
      open.setAttribute("aria-label", mode === "stopped" ? "Stopped. Show controls" : "Claude is using this tab. Show controls");
      open.title = "Show controls";
      if (mode === "stopped") stopMark(open); else keyIcon(open, 18, "var(--accent)");
      return;
    }
    if (mode === "stopped") stopMark(row); else keyIcon(row, 18, "var(--accent)");
    const label = make(row, "span", {});
    label.setAttribute("role", "status");
    label.textContent = mode === "stopped" ? "Stopped" : "Claude is using this tab";
    const right = make(row, "div", { display: "flex", "align-items": "center", gap: "2px" });
    button(right, mode === "stopped" ? "Resume" : "Stop", mode === "stopped", control(mode === "stopped" ? "resume" : "stop"), { height: "30px" });
    const min = button(right, "", false, collapse(true), ICON_BUTTON);
    svgIcon(min, [16, 16], "0 0 24 24", "M6 12h12", { fill: "none", stroke: "currentColor", "stroke-width": "1.75" });
    min.setAttribute("aria-label", "Minimise");
    min.title = "Minimise";
  }

  const wallNow = (): number => performance.timeOrigin + performance.now();

  function renderBar(): void {
    clearTimeout(barTimer);
    const mode = stopped ? "stopped" : asking ? "ask" : wallNow() < until ? "active" : null;
    if (!mode && !bar) return;
    const el = mountBar();
    if (!mode) { showBar(el, false); return; }
    // Redrawn only when something changed, so keyboard focus isn't lost.
    const key = JSON.stringify([mode, mode === "ask" ? [asking, askOwn, askOther] : collapsed]);
    if (key !== barDrawn) {
      const focused = !!root?.activeElement;
      barDrawn = key;
      el.replaceChildren();
      if (mode === "ask") drawPrompt(el, asking!); else drawBar(el, mode);
      if (focused && mode !== "ask") el.querySelector("button")?.focus();
    }
    css(el, { visibility: performance.now() < hiddenUntil ? "hidden" : "visible" });
    showBar(el, true);
    if (mode === "active") barTimer = setTimeout(renderBar, Math.max(50, until - wallNow()) + 20);
  }

  function showBar(el: HTMLElement, show: boolean): void {
    if (show === barShown) return;
    barShown = show;
    const at = { opacity: 1, transform: "translateX(-50%)" }, away = { opacity: 0, transform: "translateX(-50%) translateY(6px)" };
    if (show) {
      css(el, { display: "block" });
      if (!reduced) play(el, [away, at], { duration: 160, easing: EASE_OUT });
      return;
    }
    const hide = (): void => { if (!barShown) css(el, { display: "none" }); };
    const anim = reduced ? null : play(el, [at, away], { duration: 120, easing: "ease-in" });
    if (anim) anim.onfinish = hide; else hide();
  }

  interface BarState { until?: number; stopped?: boolean; ask?: string | null; own?: boolean; other?: boolean }

  function setState(next: BarState): void {
    if (typeof next.own === "boolean") askOwn = next.own;
    askOther = next.other === true;
    if (typeof next.until === "number") until = next.until;
    if (next.ask !== undefined) {
      if (next.ask && next.ask !== asking) { askShownAt = performance.now(); collapsed = false; }
      asking = next.ask;
    }
    const wasStopped = stopped;
    if (typeof next.stopped === "boolean") stopped = next.stopped;
    if (stopped && !wasStopped) motionId++; // ends a glide in progress
    renderBar();
  }

  browser.runtime.onMessage.addListener((msg: (BarState & { __claudeBar?: boolean }) | undefined) => {
    if (msg && msg.__claudeBar) setState(msg);
    return undefined;
  });
  browser.runtime.sendMessage({ type: "bar_query" }).then((st: BarState | undefined) => { if (st) setState(st); }, () => {});

  const owns = (el: Element | null): boolean => !!host && !!el && (el === host || host.contains(el));

  // Keep the overlay out of screenshots so Claude sees the real page.
  function hideFor(ms: number): void {
    hiddenUntil = performance.now() + ms;
    const layer = wrap;
    if (!layer) return;
    layer.style.setProperty("visibility", "hidden", "important");
    bar?.style.setProperty("visibility", "hidden", "important");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { layer.style.setProperty("visibility", "visible", "important"); bar?.style.setProperty("visibility", "visible", "important"); }, ms);
  }

  const nextPaint = (): Promise<void> => new Promise((r) => {
    const done = setTimeout(r, 120);
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(done); r(); }));
  });

  async function hideForScreenshot(): Promise<void> {
    hideFor(800);
    if (wrap) await nextPaint();
  }

  window.__claudeOverlay = { wake, glide, ripple, drag, flashRegion, toast, hideForScreenshot, isStopped: () => stopped, owns };
})();
