// Visual agent cursor, like Claude in Chrome. Lives in a closed shadow root with pointer-events:none, so it is
// invisible to elementFromPoint, read_page and page scripts. Styled only through el.style and el.animate(), because
// Firefox applies the page's CSP to <style> tags a content script injects (e.g. DuckDuckGo's default-src 'none').
(() => {
  if (window.__claudeOverlay) return;

  const IDLE_MS = 6000;
  const BAR_PRESS_GAP_MS = 1000;
  const FILLET = 14;
  const EASE_OUT = "cubic-bezier(.22,1,.36,1)";
  const SPRING = "cubic-bezier(.34,1.45,.64,1)";
  const LOGO_W = 40;
  const ASK_ARM_MS = 600;
  const MAX_MOVE_MS = 1100;
  const ORANGE = "#D97757";
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const CLAUDE_MARK = "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z";
  let hiddenUntil = 0;
  let stopped = false;
  let asking: string | null = null; // the site the open question is about
  let askShownAt = 0;
  let until = 0;
  let host: HTMLElement | undefined;
  let wrap: HTMLElement | undefined;
  let root: ShadowRoot | undefined;
  let bar: HTMLElement | undefined;
  let barLabel!: HTMLElement;
  let barButton!: HTMLElement;
  let barDeny!: HTMLElement;
  let barDot!: HTMLElement;
  let barMin!: HTMLElement;
  let barBody!: HTMLElement;
  let barFillL!: HTMLElement;
  let barFillR!: HTMLElement;
  let collapsed = false;
  let barShown = false;
  let barWasCollapsed = false;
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
  const svgIcon = (parent: Node, size: [number, number], viewBox: string, pathAttrs: Record<string, string>): void => {
    const NS = "http://www.w3.org/2000/svg";
    const svg = parent.appendChild(document.createElementNS(NS, "svg"));
    for (const [k, v] of Object.entries({ width: size[0], height: size[1], viewBox })) svg.setAttribute(k, String(v));
    const path = svg.appendChild(document.createElementNS(NS, "path"));
    for (const [k, v] of Object.entries(pathAttrs)) path.setAttribute(k, v);
  };
  // Firefox's Xray wrappers stop page-side code (element.animate) from reading add-on objects, so the keyframes and
  // options are cloned into the page first; without this every animation silently threw. Chromium has no cloneInto.
  const toPage = <T,>(v: T): T => (typeof cloneInto === "function" ? cloneInto(v, window) : v);
  const play = (el: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions): Animation | null => {
    try { return el.animate(toPage(frames), toPage(opts)); } catch { return null; }
  };

  function mount(): HTMLElement {
    if (host && host.isConnected && wrap) return wrap;
    host = css(document.createElement("div"), {
      all: "initial", position: "fixed", inset: "0", "z-index": "2147483647", "pointer-events": "none",
    });
    root = host.attachShadow({ mode: "closed" });
    const layer = make(root, "div", { position: "fixed", inset: "0", opacity: "0", transition: "opacity .35s ease" });
    wrap = layer;

    const GLOW = "inset 0 0 70px 18px rgba(217,119,87,.5)";
    const glow = make(layer, "div", { position: "fixed", inset: "0", "box-shadow": GLOW });
    if (!reduced) play(glow, [{ boxShadow: GLOW }, { boxShadow: "inset 0 0 50px 10px rgba(217,119,87,.3)" }, { boxShadow: GLOW }],
      { duration: 2200, iterations: Infinity, easing: "ease-in-out" });

    ring = make(layer, "div", {
      position: "fixed", left: "0", top: "0", width: "34px", height: "34px", margin: "-17px 0 0 -17px",
      border: `2px solid ${ORANGE}`, "border-radius": "50%", opacity: "0", "box-sizing": "border-box",
    });

    cursor = make(layer, "div", { position: "fixed", left: "0", top: "0", "will-change": "transform" });
    arrow = make(cursor, "div", { width: "20px", height: "22px", filter: "drop-shadow(0 2px 3px rgba(0,0,0,.35))", "transform-origin": "2px 1.5px" });
    svgIcon(arrow, [20, 22], "0 0 20 22", { d: "M2 1.5v17l4.6-4.2 3 6.3 2.8-1.3-2.9-6.1H16z", fill: "#141414", stroke: "#fff", "stroke-width": "1.5", "stroke-linejoin": "round" });
    const tag = make(cursor, "div", {
      position: "absolute", left: "15px", top: "19px", display: "flex", "align-items": "center", gap: "4px",
      padding: "3px 7px 3px 5px", "border-radius": "3px 999px 999px 999px", background: ORANGE, color: "#fff",
      font: "600 11px/1 system-ui,sans-serif", "white-space": "nowrap", "box-shadow": "0 2px 6px rgba(0,0,0,.25)",
    });
    svgIcon(tag, [11, 11], "0 0 24 24", { d: CLAUDE_MARK, fill: "#fff" });
    tag.appendChild(document.createTextNode("Claude"));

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
    play(ring, [{ opacity: 1, scale: 0.3 }, { opacity: 0, scale: 1.7 }], { duration: reduced ? 1 : 550, easing: "ease-out" });
    play(arrow, [{ scale: 1 }, { scale: 0.82 }, { scale: 1 }], { duration: 220, easing: "ease-out" });
  }

  function pathLine(layer: HTMLElement, from: Point, to: Point): SVGElement {
    const NS = "http://www.w3.org/2000/svg";
    const svg = layer.appendChild(document.createElementNS(NS, "svg"));
    css(svg as unknown as HTMLElement, { position: "fixed", inset: "0", width: "100%", height: "100%", overflow: "visible" });
    const line = svg.appendChild(document.createElementNS(NS, "line"));
    const attrs: Record<string, string> = {
      x1: String(from.x), y1: String(from.y), x2: String(to.x), y2: String(to.y),
      stroke: ORANGE, "stroke-width": "2", "stroke-dasharray": "6 6", "stroke-linecap": "round", opacity: "0.7",
    };
    for (const [k, v] of Object.entries(attrs)) line.setAttribute(k, v);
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
      outline: `2px solid ${ORANGE}`, "outline-offset": "0", "box-sizing": "border-box",
    });
    const fade = play(box, [{ opacity: 1 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], { duration: reduced ? 1 : 400, fill: "forwards" });
    if (fade) fade.onfinish = () => box.remove(); else box.remove();
  }

  // textContent only: the text can come from the page.
  function toast(text: string): void {
    wake();
    const box = make(mount(), "div", {
      position: "fixed", right: "16px", bottom: "16px", "max-width": "320px", padding: "8px 12px", "border-radius": "10px",
      background: "#141414", color: "#fff", font: "500 12px/1.4 system-ui,sans-serif", "box-shadow": "0 4px 14px rgba(0,0,0,.3)",
      "border-left": `3px solid ${ORANGE}`, "overflow-wrap": "anywhere",
    });
    box.textContent = text;
    const fade = play(box, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none", offset: 0.1 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }],
      { duration: reduced ? 2000 : 2400, fill: "forwards" });
    if (fade) fade.onfinish = () => box.remove(); else setTimeout(() => box.remove(), 2400);
  }


  // The Stop bar. Only the bar itself takes pointer events. Only a real click (isTrusted) counts: Claude's own
  // events, dispatched from the content script, are never trusted.
  const dark = matchMedia("(prefers-color-scheme: dark)");

  function mountBar(): HTMLElement {
    if (bar && bar.isConnected) return bar;
    mount();
    bar = make(root!, "div", {
      position: "fixed", left: "50%", bottom: "0", transform: "translateX(-50%)", display: "none", "align-items": "center", gap: "10px",
      padding: "8px 8px 8px 12px", "border-radius": `${FILLET}px ${FILLET}px 0 0`, "pointer-events": "auto", "user-select": "none",
      font: "500 13px/1 system-ui,sans-serif", "white-space": "nowrap", "box-sizing": "border-box", "max-width": "calc(100vw - 24px)",
      // The spring easing overshoots; without a floor the shape would dip below the logo and cut it.
      "min-width": `${LOGO_W}px`,
    });
    // Concave flares where the bar meets the window edge, so it reads as part of the frame rather than a box on top.
    const fillet = { position: "absolute", bottom: "0", width: `${FILLET}px`, height: `${FILLET}px`, "pointer-events": "none" };
    barFillL = make(bar, "span", { ...fillet, left: `-${FILLET}px` });
    barFillR = make(bar, "span", { ...fillet, right: `-${FILLET}px` });
    // The logo sits outside the clipped row so a morph can never cut it; the row clips the words and buttons.
    barDot = make(bar, "span", { width: "16px", height: "16px", display: "flex", flex: "none" });
    barBody = make(bar, "div", { display: "flex", "align-items": "center", gap: "10px", flex: "1", "min-width": "0", overflow: "hidden" });
    svgIcon(barDot, [16, 16], "0 0 24 24", { d: CLAUDE_MARK, fill: ORANGE });
    barLabel = make(barBody, "span", {});
    barButton = make(barBody, "button", {
      all: "unset", cursor: "pointer", padding: "7px 14px", "border-radius": "999px", color: "#fff",
      font: "600 13px/1 system-ui,sans-serif", background: ORANGE,
    });
    barDeny = make(barBody, "button", {
      all: "unset", cursor: "pointer", padding: "7px 14px", "border-radius": "999px", color: "inherit",
      font: "600 13px/1 system-ui,sans-serif", "box-shadow": `inset 0 0 0 1.5px ${ORANGE}`, display: "none",
    });
    barMin = make(barBody, "button", {
      all: "unset", cursor: "pointer", width: "26px", height: "26px", display: "flex", "align-items": "center",
      "justify-content": "center", "border-radius": "999px", font: "600 16px/1 system-ui,sans-serif", color: "inherit", opacity: ".65",
    });
    barMin.textContent = "–";
    barMin.title = "Minimise";
    barMin.setAttribute("aria-label", "Minimise");
    for (const b of [barButton, barDeny, barMin]) {
      b.setAttribute("type", "button");
      b.tabIndex = 0;
      b.addEventListener("mousedown", (e) => e.preventDefault());
    }
    // Stop turns this same button into Resume, so a double-click would undo itself without the gap. The permission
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
    barButton.addEventListener("click", (e) => {
      if (asking && !stopped) return answer(true)(e);
      if (!trusted(e)) return;
      browser.runtime.sendMessage({ type: "control", action: stopped ? "resume" : "stop" }).catch(() => {});
    });
    barDeny.addEventListener("click", answer(false));
    barMin.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      e.stopPropagation();
      collapsed = true;
      renderBar();
    });
    bar.addEventListener("click", (e) => {
      if (!collapsed || !e.isTrusted) return;
      collapsed = false;
      renderBar();
    });
    return bar;
  }

  const wallNow = (): number => performance.timeOrigin + performance.now();

  function renderBar(): void {
    clearTimeout(barTimer);
    const mode = stopped ? "stopped" : asking ? "ask" : wallNow() < until ? "active" : null;
    if (!mode && !bar) return;
    const el = mountBar();
    if (!mode) { slideBar(el, false); return; }
    const night = dark.matches;
    const bg = night ? "#1f1d1b" : "#fffaf5";
    const resized = barShown && collapsed !== barWasCollapsed;
    barWasCollapsed = collapsed;
    const fromW = barShown ? el.getBoundingClientRect().width : LOGO_W;
    css(el, {
      display: "flex", background: bg, color: night ? "#f3efe9" : "#2a2118",
      "box-shadow": night ? "0 -6px 20px rgba(0,0,0,.5)" : "0 -6px 20px rgba(60,35,20,.16)",
      padding: collapsed ? "7px 12px" : "8px 8px 8px 12px", cursor: collapsed ? "pointer" : "default",
      visibility: performance.now() < hiddenUntil ? "hidden" : "visible",
    });
    css(barFillL, { background: `radial-gradient(circle at 0 0, transparent ${FILLET}px, ${bg} ${FILLET + 0.5}px)` });
    css(barFillR, { background: `radial-gradient(circle at 100% 0, transparent ${FILLET}px, ${bg} ${FILLET + 0.5}px)` });
    for (const part of [barLabel, barButton, barMin]) css(part, { display: collapsed ? "none" : part === barLabel ? "inline" : "flex" });
    css(barBody, { display: collapsed ? "none" : "flex" });
    el.title = collapsed ? "Claude for Firefox: click to open" : "";
    barDot.querySelector("path")?.setAttribute("fill", mode === "stopped" ? "#d03b30" : ORANGE);
    barLabel.textContent = mode === "stopped" ? "Stopped" : mode === "ask" ? `Let Claude read and act on ${asking!.replace(/^https?:\/\//, "")}?` : "Claude is using this tab";
    barButton.textContent = mode === "stopped" ? "Resume" : mode === "ask" ? "Allow" : "Stop";
    barDeny.textContent = "Don't allow";
    css(barDeny, { display: mode === "ask" && !collapsed ? "inline-block" : "none" });
    css(barButton, { background: mode === "stopped" ? (night ? "#4a423b" : "#2a2118") : ORANGE });
    if (!barShown) slideBar(el, true);
    else if (resized && !reduced) {
      const toW = el.getBoundingClientRect().width;
      play(el, [{ width: `${fromW}px` }, { width: `${toW}px` }], { duration: 380, easing: SPRING });
      fadeText([{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: EASE_OUT });
    }
    if (mode === "active") barTimer = setTimeout(renderBar, Math.max(50, until - wallNow()) + 20);
  }

  // The logo stays put while the words and buttons fade, so the blob always shows whose bar it is.
  function fadeText(frames: Keyframe[], opts: KeyframeAnimationOptions): void {
    for (const part of [barLabel, barButton, barDeny, barMin]) play(part, frames, opts);
  }

  // Dynamic-Island style: rises out of the edge as a logo-sized blob, then stretches into the bar; leaving reverses it.
  function slideBar(el: HTMLElement, show: boolean): void {
    if (show === barShown) return;
    barShown = show;
    const down = "translateX(-50%) translateY(110%)";
    const up = "translateX(-50%) translateY(0)";
    if (show) {
      css(el, { display: "flex" });
      if (reduced) return;
      const toW = el.getBoundingClientRect().width;
      play(el, [
        { transform: down, width: `${LOGO_W}px`, easing: EASE_OUT },
        { transform: up, width: `${LOGO_W}px`, offset: 0.35, easing: SPRING },
        { transform: up, width: `${toW}px` },
      ], { duration: 620 });
      fadeText([{ opacity: 0 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }], { duration: 620, easing: "ease-out" });
      return;
    }
    const fromW = el.getBoundingClientRect().width;
    const anim = reduced ? null : play(el, [
      { transform: up, width: `${fromW}px`, easing: "cubic-bezier(.4,0,.2,1)" },
      { transform: up, width: `${LOGO_W}px`, offset: 0.55, easing: "cubic-bezier(.4,0,1,1)" },
      { transform: down, width: `${LOGO_W}px` },
    ], { duration: 480 });
    if (!reduced) fadeText([{ opacity: 1 }, { opacity: 0, offset: 0.3 }, { opacity: 0 }], { duration: 480 });
    const hide = (): void => { if (!barShown) css(el, { display: "none" }); };
    if (anim) anim.onfinish = hide; else hide();
  }

  dark.addEventListener("change", renderBar);

  function setState(next: { until?: number; stopped?: boolean; ask?: string | null }): void {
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

  browser.runtime.onMessage.addListener((msg: { __claudeBar?: boolean; until?: number; stopped?: boolean; ask?: string | null } | undefined) => {
    if (msg && msg.__claudeBar) setState(msg);
    return undefined;
  });
  browser.runtime.sendMessage({ type: "bar_query" }).then((st: { until?: number; stopped?: boolean; ask?: string | null } | undefined) => { if (st) setState(st); }, () => {});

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
