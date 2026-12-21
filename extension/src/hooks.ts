// Page hooks: records the console and answers pop-up dialogs while Claude drives the tab. Registered at
// document_start in every frame, only while the add-on is on. Wrappers are installed with exportFunction instead of a
// <script> tag, because Firefox applies the page's CSP to injected scripts.
import { redact } from "./lib/redact";
import { createRing } from "./lib/ring";
import { describeArgs, errorText } from "./lib/describe";
import { RING_CAP, clip, formatReport, type ConsoleLevel, type ConsoleEntry, type ReportQuery } from "./lib/console-report";
import { originOf } from "./lib/origin";
import { DEFAULT_DIALOG_MODE, decide, dialogLine, isDialogMode, MESSAGE_MAX, type DialogKind, type DialogState } from "./lib/dialog";

(() => {
  if (window.__claudeHooksLoaded) return;
  window.__claudeHooksLoaded = true;

  const since = Date.now();
  const late = document.readyState !== "loading";
  const ring = createRing<ConsoleEntry>(RING_CAP);
  let dialogs: DialogState = { until: 0, mode: DEFAULT_DIALOG_MODE };
  let recording = true;

  function record(level: ConsoleLevel, text: string): void {
    if (recording) ring.push({ t: Date.now(), level, text: clip(redact(clip(text, 8000))) });
  }

  const page = window.wrappedJSObject;
  const LEVELS = ["log", "info", "warn", "error", "debug"] as const;
  const DIALOGS = ["alert", "confirm", "prompt"] as const;

  // An add-on reload kills every exported function, so a later injection must wrap the page's own originals,
  // which are kept on a page object the first injection created.
  function stashOf(): Record<string, (...a: unknown[]) => unknown> {
    const existing = page.console.__latchkeyOriginals;
    if (existing) return existing;
    const stash = new page.Object();
    for (const n of LEVELS) stash[n] = page.console[n];
    for (const n of DIALOGS) stash[n] = page[n];
    // A descriptor object built here would be an add-on object, which page code (page.Object.defineProperty)
    // can't read under Firefox's Xray rules, so assign through the waiver instead.
    page.console.__latchkeyOriginals = stash;
    return stash;
  }

  // The rest-args array belongs to the add-on, and page code (the original console.log, alert...) can't read it
  // under Xray rules, so rebuild it as a page array before calling through.
  function pageArgs(args: unknown[]): unknown[] {
    const out = new page.Array();
    for (const a of args) out.push(a);
    return out;
  }

  function textOf(v: unknown): string {
    return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
  }

  function report(kind: DialogKind, message: string, label: string): void {
    const text = clip(redact(clip(message, 8000)), MESSAGE_MAX);
    browser.runtime.sendMessage({ type: "dialog", kind, message: text, label }).catch(() => {});
    record("info", dialogLine({ kind, message: text, label }));
  }

  function install(): void {
    const originals = stashOf();
    for (const level of LEVELS) {
      const original = originals[level]!;
      exportFunction(function (this: unknown, ...args: unknown[]) {
        try { record(level, describeArgs(args)); } catch { /* never break the page's own logging */ }
        return original.apply(this, pageArgs(args));
      }, page.console, { defineAs: level });
    }
    for (const kind of DIALOGS) {
      const original = originals[kind]!;
      exportFunction(function (this: unknown, ...args: unknown[]) {
        const message = textOf(args[0]);
        const answer = decide(dialogs, Date.now(), kind, textOf(args[1]));
        if (!answer) return original.apply(this, pageArgs(args));
        report(kind, message, answer.label);
        return answer.value;
      }, page, { defineAs: kind });
    }
  }

  try { install(); } catch { /* a page that froze its console is still readable through error events */ }

  window.addEventListener("error", (e) => {
    if (typeof e.message !== "string") return;
    const where = e.filename ? ` (${e.filename}:${e.lineno}:${e.colno})` : "";
    let detail = "";
    try { detail = e.error && typeof e.error === "object" ? errorText(e.error).split("\n").slice(1).join("\n") : ""; } catch { /* no stack */ }
    record("exception", `Uncaught ${e.message}${where}${detail ? `\n${detail}` : ""}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    let reason = "";
    try { reason = describeArgs([e.reason]); } catch { reason = "(unreadable)"; }
    record("exception", `Unhandled promise rejection: ${reason}`);
  });

  browser.runtime.onMessage.addListener((msg: { __claudeHooks?: boolean; cmd?: string; args?: unknown } | undefined) => {
    if (!msg || !msg.__claudeHooks) return undefined;
    if (msg.cmd === "dialogs_until") {
      const a = msg.args as Partial<DialogState> | undefined;
      if (a && typeof a.until === "number" && isDialogMode(a.mode)) dialogs = { until: a.until, mode: a.mode };
      return Promise.resolve(true);
    }
    if (msg.cmd === "console_read") {
      const q = (msg.args ?? {}) as ReportQuery & { clear?: boolean; _expectHost?: string };
      if (q._expectHost !== undefined && originOf(location.href) !== q._expectHost) return undefined;
      const text = formatReport(ring.items(), { url: location.href, since, late, dropped: ring.dropped() }, q);
      if (q.clear) ring.clear();
      return Promise.resolve(text);
    }
    return undefined;
  });

  browser.runtime.sendMessage({ type: "dialogs_query" }).then((a: (Partial<DialogState> & { private?: boolean }) | undefined) => {
    if (a?.private) { recording = false; ring.clear(); }
    if (a && typeof a.until === "number" && isDialogMode(a.mode)) dialogs = { until: a.until, mode: a.mode };
  }).catch(() => {});
})();
