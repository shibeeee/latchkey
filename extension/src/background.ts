/* Latchkey: background page. Talks to the local helper through native messaging and runs its commands. */
import type { AuditEntry, BridgeStatus, HostProblem } from "./setup";
import { createNetworkLog, statusProblem, type NetEvent, type NetworkQuery } from "./lib/network";
import { loadUploads } from "./lib/upload";
import { originOf } from "./lib/origin";
import { coverBoxes, sameLayout, toImage, type Box, type FrameScan } from "./lib/sensitive";
import { createApprovals } from "./lib/approval";
import { ACTING_ON_TAB, READING_TAB, createPrompter, refusalFor, siteLabel } from "./lib/ask";
import { STOPPED_MESSAGE, applyStopAction, isStopAction, stopRefusal } from "./lib/stop";
import { containerName, pickContainer, type ContainerInfo } from "./lib/containers";
import { ACTIVE_WINDOW_MS, QUEUE_MAX, MESSAGE_MAX, TOAST_GAP_MS, DEFAULT_DIALOG_MODE, createReportLimiter, dialogLine, isDialogMode, toastLine, type DialogKind, type DialogMode, type DialogReport } from "./lib/dialog";

const HOST_NAME = "latchkey_helper";
const AUDIT_MAX = 300;
const BACKOFF_MAX = 30000;
const STABLE_MS = 2000;

let enabled = true;
let port: browser.runtime.Port | null = null;
let connected = false;
let backoff = 1000;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let problem: HostProblem = "";
let lastError = "";
let dialogMode: DialogMode = DEFAULT_DIALOG_MODE;
let stopped = false;
let askBeforeActing = true;
let autoAllowOpened = false;
let askAttention = false;

const approvals = createApprovals();
let askShown = new Set<number>();

// ---------------- badge / status ----------------
// Nothing is shown while all is well; the title says the state in words, also for screen readers.
function setBadge(): void {
  const [text, color, title] = !enabled ? ["off", "#66635b", "turned off"]
    : stopped ? ["■", "#a63a2c", "stopped"]
    : askAttention ? [String(prompter.pending().length || 1), "#a94f30", "Claude is waiting for your answer"]
    : connected ? ["", "#66635b", "connected"]
    : ["!", "#66635b", "not connected"];
  browser.browserAction.setBadgeText({ text });
  browser.browserAction.setBadgeBackgroundColor({ color });
  browser.browserAction.setBadgeTextColor({ color: "#ffffff" });
  browser.browserAction.setTitle({ title: `Latchkey: ${title}` });
}

function currentStatus(): BridgeStatus {
  return { enabled, connected, problem, lastError, stopped };
}

// ---------------- connection ----------------
function disconnect(): void {
  clearTimeout(reconnectTimer ?? undefined);
  reconnectTimer = null;
  if (port) {
    const p = port;
    port = null;
    p.onMessage.removeListener(onHostMessage);
    p.onDisconnect.removeListener(onHostGone);
    try { p.disconnect(); } catch { /* ignore */ }
  }
  connected = false;
  setBadge();
}

function scheduleReconnect(): void {
  clearTimeout(reconnectTimer ?? undefined);
  if (!enabled) return;
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, BACKOFF_MAX);
}

// Only plain web addresses may be opened (the bridge checks this too). Other schemes such as calculator:,
// ms-settings:, search-ms:, vscode:, file:, view-source:, moz-extension:, data: or javascript: could hand off to
// other programs or privileged pages, and Firefox would ask the user to allow it.
function webUrlOrThrow(input: unknown): string {
  const s = String(input || "").trim();
  const refuse = (): never => { throw new Error("Only http(s) URLs are allowed. Other kinds of links (apps, files, browser pages) can't be opened."); };
  if (!s || s.includes("\\") || s.startsWith("//") || /[\u0000- \u007f]/.test(s)) refuse();
  let candidate = s;
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(s)) refuse();
    candidate = `https://${s}`;
  }
  let u: URL | undefined;
  try { u = new URL(candidate); } catch { refuse(); }
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return refuse();
  return u.href;
}

let connectedAt = 0;

function connect(): void {
  clearTimeout(reconnectTimer ?? undefined);
  reconnectTimer = null;
  if (!enabled) { setBadge(); return; }
  if (port) return;
  let p: browser.runtime.Port;
  try {
    p = browser.runtime.connectNative(HOST_NAME);
  } catch (e) {
    problem = "failed";
    lastError = String((e as Error).message || e);
    setBadge();
    scheduleReconnect();
    return;
  }
  port = p;
  p.onMessage.addListener(onHostMessage);
  p.onDisconnect.addListener(onHostGone);
  p.postMessage({ type: "hello", version: browser.runtime.getManifest().version, stopped, ask: askBeforeActing });
}

function onHostMessage(msg: { type?: string; id?: number | null; cmd?: unknown; args?: CmdArgs } | null): void {
  if (msg && msg.type === "ready") {
    connected = true;
    connectedAt = Date.now();
    backoff = 1000;
    problem = "";
    lastError = "";
    setBadge();
    return;
  }
  if (msg && msg.id != null && typeof msg.cmd === "string") handleRequest({ id: msg.id, cmd: msg.cmd, args: msg.args });
}

function onHostGone(p: browser.runtime.Port): void {
  if (port !== p) return;
  const detail = (p.error && p.error.message) || (browser.runtime.lastError && browser.runtime.lastError.message) || "";
  const wasStable = connected && Date.now() - connectedAt >= STABLE_MS;
  if (wasStable) backoff = 1000; // a helper that ran fine and exited (for example after an update) is restarted within a second
  port = null;
  connected = false;
  if (/no such native application|not found|not allowed|doesn't exist|does not exist/i.test(detail)) problem = "missing";
  else if (wasStable) problem = "lost";
  else problem = "failed";
  lastError = detail;
  setBadge();
  scheduleReconnect();
}

async function loadSettings(): Promise<void> {
  const st = await browser.storage.local.get("enabled");
  enabled = st.enabled !== undefined ? !!st.enabled : true;
  const { dialogMode: mode } = await browser.storage.local.get("dialogMode");
  dialogMode = isDialogMode(mode) ? mode : DEFAULT_DIALOG_MODE;
  const { askBeforeActing: ask } = await browser.storage.local.get("askBeforeActing");
  askBeforeActing = ask !== false;
  const { autoAllowOpened: auto } = await browser.storage.local.get("autoAllowOpened");
  autoAllowOpened = auto === true;
  browser.storage.local.remove(["token", "port"]).catch(() => {});
}

browser.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local" || !("enabled" in changes || "dialogMode" in changes || "askBeforeActing" in changes || "autoAllowOpened" in changes)) return;
  await loadSettings();
  if (!autoAllowOpened) approvals.dropOpened();
  if ("askBeforeActing" in changes) {
    try { port?.postMessage({ type: "ask_mode", ask: askBeforeActing }); } catch { /* the helper learns it from the next hello */ }
    if (!askBeforeActing) prompter.settleAll("allow");
  }
  if (!("enabled" in changes)) return;
  if (!enabled) { await stopDialogs(); setStopped(false); prompter.settleAll("cancel"); approvals.clear(); }
  await syncHooks();
  syncNetwork();
  disconnect();
  backoff = 1000;
  if (enabled) connect();
});

// ---------------- page hooks (console and dialogs) ----------------
// Registered only while the add-on is on, so a switched-off add-on leaves every new page's console untouched.
let hooksRegistration: browser.contentScripts.RegisteredContentScript | null = null;

// Calls run one after another, so quick on/off toggles can't register the script twice or lose a registration.
let hooksChain: Promise<void> = Promise.resolve();

function syncHooks(): Promise<void> {
  hooksChain = hooksChain.then(async () => {
    if (enabled && !hooksRegistration) {
      hooksRegistration = await browser.contentScripts.register({
        matches: ["<all_urls>"], js: [{ file: "hooks.js" }], runAt: "document_start", allFrames: true, matchAboutBlank: true,
      });
    } else if (!enabled && hooksRegistration) {
      const r = hooksRegistration;
      hooksRegistration = null;
      await r.unregister();
    }
  }).catch(() => {});
  return hooksChain;
}

// ---------------- network log ----------------
// Non-blocking listeners that ask for no headers, so cookies and Authorization values are never seen.
const netLog = createNetworkLog();
const netFilter = { urls: ["<all_urls>"] };
interface NetEventApi { hasListener(h: unknown): boolean; addListener(h: unknown, filter: typeof netFilter): void; removeListener(h: unknown): void }
const netListeners = [
  [browser.webRequest.onBeforeRequest, netLog.before],
  [browser.webRequest.onBeforeRedirect, netLog.redirect],
  [browser.webRequest.onCompleted, netLog.complete],
  [browser.webRequest.onErrorOccurred, netLog.error],
] as unknown as [NetEventApi, (d: NetEvent) => void][];

function syncNetwork(): void {
  for (const [event, handler] of netListeners) {
    if (enabled && !event.hasListener(handler)) event.addListener(handler, netFilter);
    else if (!enabled && event.hasListener(handler)) event.removeListener(handler);
  }
  if (!enabled) netLog.clear();
}

const agentActive = new Map<number, number>();
const dialogQueue = new Map<number, { site: string | undefined; lines: string[] }>();

function dialogState(tabId: number): { until: number; mode: DialogMode } {
  return { until: agentActive.get(tabId) ?? 0, mode: dialogMode };
}

// The page a message came from. A new page can ask before Firefox has reported the tab's new address.
const senderUrl = (sender: browser.runtime.MessageSender): string | undefined => (sender.frameId === 0 ? sender.url : sender.tab?.url);

const reports = createReportLimiter();
const toastPending = new Map<number, { n: number }>();

// Switched off: pages must stop answering dialogs at once, not when the window runs out.
async function stopDialogs(): Promise<void> {
  agentActive.clear();
  dialogQueue.clear();
  reports.clear();
  const tabs = await browser.tabs.query({}).catch(() => []);
  for (const t of tabs) {
    if (t.id !== undefined) browser.tabs.sendMessage(t.id, { __claudeHooks: true, cmd: "dialogs_until", args: { until: 0, mode: dialogMode } }).catch(() => {});
  }
}

// The question a tab shows: its own, or one about a tab the user can't see while this one is in front.
function questionOn(tabId: number): { ask: string | null; own: boolean; other: boolean } {
  const about = !prompter.has(tabId) && visitor?.host === tabId ? visitor.about : tabId;
  return { ask: prompter.siteFor(about), own: approvals.isOwn(about), other: about !== tabId };
}

const barState = (tabId: number) => ({ until: agentActive.get(tabId) ?? 0, stopped, ...questionOn(tabId) });

const tellBar = (tabId: number): void => {
  browser.tabs.sendMessage(tabId, { __claudeBar: true, ...barState(tabId) }, { frameId: 0 }).catch(() => {});
};

// ---------------- permission ----------------
// One OK covers a site in a tab the user opened, or a site in all of the tabs Claude opened. See lib/approval.ts.
let shownPending = new Set<number>();
let visitor: { host: number; about: number } | null = null;
let askRun = 0;

// Claude's tabs open in the background, so a question about one is also shown on the tab the user is looking at.
async function findHost(): Promise<typeof visitor> {
  const [first] = prompter.pending();
  if (!first) return null;
  const [front] = await browser.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (front?.id === undefined || prompter.has(front.id) || isPrivileged(front.url)) return null;
  try { await ensureContent(front); } catch { return null; } // the toolbar badge and popup still show it
  return { host: front.id, about: first.tabId };
}

async function refreshAsk(): Promise<void> {
  const run = ++askRun;
  const host = await findHost();
  if (run !== askRun) return;
  visitor = host;
  const now = new Set(prompter.tabs());
  const shown = new Set([...now, ...(host ? [host.host] : [])]);
  for (const id of new Set([...shownPending, ...shown])) tellBar(id);
  shownPending = shown;
  askShown = new Set([...askShown].filter((id) => now.has(id)));
  let attention = false;
  for (const id of now) {
    const t = await browser.tabs.get(id).catch(() => null);
    if (!t?.active || !askShown.has(id)) attention = true;
  }
  askAttention = attention;
  setBadge();
}

const prompter = createPrompter({
  now: Date.now,
  schedule: (fn, ms) => { const h = setTimeout(fn, ms); return () => clearTimeout(h); },
  onChange: () => { void refreshAsk(); },
});

// What Claude is told about a tab: its title and address only once the site is approved.
function tabInfo(tab: browser.tabs.Tab): Record<string, unknown> {
  if (!askBeforeActing) return { title: tab.title, url: tab.url };
  return mayUse(tab) ? { title: tab.title, url: tab.url, approved: true } : { site: siteLabel(originOf(tab.url)), approved: false };
}

const mayUse = (tab: browser.tabs.Tab): boolean => !askBeforeActing || (tab.id !== undefined && approvals.check(tab.id, tab.url));

browser.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "complete" && prompter.pending().length) void refreshAsk(); // a new page has no question on it yet
  if (info.url === undefined) return;
  approvals.onUrl(tabId, info.url);
  prompter.moved(tabId, originOf(info.url));
  if (askBeforeActing && !approvals.check(tabId, info.url)) endActive(tabId);
});

let lastSwitch: { tabId: number; previousTabId?: number } = { tabId: -1 };
const newborn = new Map<number, number>(); // a tab that just opened from one of Claude's -> that one

// A page in Claude's background tab opened a new tab, and Firefox switched to it. Puts the user back where they were.
function stayPut(): void {
  const { tabId, previousTabId } = lastSwitch;
  const opener = newborn.get(tabId);
  if (opener === undefined || previousTabId === undefined || previousTabId === opener) return;
  newborn.delete(tabId);
  browser.tabs.update(previousTabId, { active: true }).catch(() => {});
}

browser.tabs.onActivated.addListener((info) => {
  lastSwitch = info;
  stayPut();
  if (prompter.pending().length) void refreshAsk();
});

// A pop-up or link opened from one of Claude's tabs is Claude's too, which only means its site is asked about once.
browser.tabs.onCreated.addListener((tab) => {
  const { id, openerTabId } = tab;
  if (id === undefined || openerTabId === undefined || !approvals.isOwn(openerTabId)) return;
  approvals.own(id);
  newborn.set(id, openerTabId);
  setTimeout(() => newborn.delete(id), 1000);
  stayPut(); // Firefox may report the switch before the new tab
});

// Claude may load pages in its own tabs, and close them, without asking. Everything else on the list needs an OK.
const FREE_IN_OWN_TAB: ReadonlySet<string> = new Set(["navigate", "tab_close"]);

interface Pass { tabId: number; site: string | undefined; visit: number }

// The same approved page visit as when the command started. The tab may have moved, or the OK been revoked, since.
async function stillApproved(pass: Pass): Promise<boolean> {
  const now = await browser.tabs.get(pass.tabId).catch(() => null);
  return !!now && approvals.visit(pass.tabId, now.url) === pass.visit && approvals.check(pass.tabId, now.url);
}

// Returns what was approved, or null when the command needs no approval. Anything unclear is refused.
async function ensureApproved(cmd: string, tab: browser.tabs.Tab | null): Promise<Pass | null> {
  if (!askBeforeActing || !(ACTING_ON_TAB.has(cmd) || READING_TAB.has(cmd))) return null;
  if (!tab || tab.id === undefined) throw new Error("That tab wasn't found, so nothing was done. Use tabs_list to see the open tabs.");
  const id = tab.id;
  const site = originOf(tab.url);
  const loads = FREE_IN_OWN_TAB.has(cmd);
  if (loads && approvals.isOwn(id)) return null;
  if (!loads && (site === undefined || isPrivileged(tab.url))) throw new Error(notAPage(tab));
  const visit = approvals.visit(id, tab.url);
  if (approvals.check(id, tab.url)) return { tabId: id, site, visit };
  const answer = prompter.request({ tabId: id, site, perSite: approvals.isOwn(id) });
  if (!isPrivileged(tab.url)) {
    try { await ensureContent(tab); askShown.add(id); void refreshAsk(); } catch { /* the toolbar badge and popup still show the question */ }
  }
  const result = await answer;
  if (result === "cancel") throw new Error(STOPPED_MESSAGE);
  if (result === "deny" && site !== undefined && approvals.isOwn(id)) approvals.refuse(site);
  if (result !== "allow") throw new Error(refusalFor(result, site));
  // The OK was for the site in the question. If the tab has left it, the OK isn't carried over.
  const fresh = await browser.tabs.get(id).catch(() => null);
  if (!fresh || originOf(fresh.url) !== site || approvals.visit(id, fresh.url) !== visit) throw new Error(refusalFor("moved", site));
  if (site !== undefined) approvals.grant(id, site);
  return { tabId: id, site, visit };
}

// A revoked permission also stops a click or drag that is still on its way in the page.
function revoke(tabId: number | undefined, site: string): void {
  if (tabId !== undefined) approvals.revokeTab(tabId); else approvals.revokeSite(site);
  browser.tabs.query({}).then((tabs) => {
    for (const t of tabs) {
      if (t.id === undefined || (tabId !== undefined ? t.id !== tabId : !approvals.isOwn(t.id) || originOf(t.url) !== site)) continue;
      endActive(t.id);
      sendToPage(t, "revoked", {});
    }
  }, () => {});
}

// Stop is global and lives only in memory, so a browser restart clears it. In-flight commands are failed by the
// helper at once; the page scripts check the flag again right before they dispatch events.
function setStopped(next: boolean): void {
  if (next === stopped) return;
  stopped = next;
  setBadge();
  try { port?.postMessage({ type: "stopped", stopped }); } catch { /* the helper learns it from the next hello */ }
  if (stopped) { void stopDialogs(); prompter.settleAll("cancel"); }
  browser.tabs.query({}).then((tabs) => { for (const t of tabs) if (t.id !== undefined) tellBar(t.id); }, () => {});
}

// Tells every frame of the tab that Claude is driving it, so their dialogs can be answered.
function markActive(tabId: number): void {
  if ((agentActive.get(tabId) ?? 0) < Date.now()) reports.newWindow(tabId);
  agentActive.set(tabId, Date.now() + ACTIVE_WINDOW_MS);
  tellBar(tabId);
  browser.tabs.sendMessage(tabId, { __claudeHooks: true, cmd: "dialogs_until", args: dialogState(tabId) }).catch(() => {});
}

// Claude no longer has this page: its pop-ups are the user's again, and the bar goes away.
function endActive(tabId: number): void {
  dialogQueue.delete(tabId);
  if (!agentActive.delete(tabId)) return;
  tellBar(tabId);
  browser.tabs.sendMessage(tabId, { __claudeHooks: true, cmd: "dialogs_until", args: dialogState(tabId) }).catch(() => {});
}

const sendToast = (tabId: number, text: string): void => {
  browser.tabs.sendMessage(tabId, { __claude: true, cmd: "toast", args: { text } }, { frameId: 0 }).catch(() => {});
};

// At most one toast per TOAST_GAP_MS; the ones in between are folded into a single follow-up.
function toast(tabId: number, r: DialogReport): void {
  if (reports.toastNow(tabId, Date.now())) { sendToast(tabId, toastLine(r)); return; }
  const waiting = toastPending.get(tabId);
  if (waiting) { waiting.n++; return; }
  const entry = { n: 1 };
  toastPending.set(tabId, entry);
  setTimeout(() => {
    toastPending.delete(tabId);
    reports.toastNow(tabId, Date.now());
    sendToast(tabId, `Latchkey answered ${entry.n} more pop-up${entry.n > 1 ? "s" : ""}.`);
  }, TOAST_GAP_MS);
}

// Past the cap the page's dialogs are still answered, just not reported.
function queueDialog(tabId: number, site: string | undefined, r: DialogReport): void {
  if (!reports.admit(tabId)) return;
  const held = dialogQueue.get(tabId);
  dialogQueue.set(tabId, { site, lines: [...(held && held.site === site ? held.lines : []), dialogLine(r)].slice(-QUEUE_MAX) });
  toast(tabId, r);
}

// Dialog text is page content, so it goes out only while the tab is still on, and approved for, the site it came from.
function withDialogs(tab: browser.tabs.Tab | null, result: unknown): unknown {
  const held = tab?.id === undefined ? undefined : dialogQueue.get(tab.id);
  if (!held || !tab || Array.isArray(result) || !mayUse(tab) || held.site !== originOf(tab.url)) return result;
  dialogQueue.delete(tab.id!);
  const { lines } = held;
  if (typeof result === "string") return `${result}\n${lines.join("\n")}`;
  if (result && typeof result === "object") return { ...result, dialogs: lines };
  return result;
}

browser.tabs.onRemoved.addListener((id) => { approvals.forget(id); prompter.forget(id); agentActive.delete(id); dialogQueue.delete(id); reports.forget(id); netLog.remove(id); });

// ---------------- audit log ----------------
let auditChain: Promise<void> = Promise.resolve();
function audit(entry: AuditEntry): void {
  auditChain = auditChain.then(async () => {
    const { audit: list = [] } = (await browser.storage.local.get("audit")) as { audit?: AuditEntry[] };
    list.push(entry);
    if (list.length > AUDIT_MAX) list.splice(0, list.length - AUDIT_MAX);
    await browser.storage.local.set({ audit: list });
  }).catch(() => {});
}

// ---------------- helpers ----------------
interface CmdArgs { tabId?: number; url?: string; [key: string]: unknown }
type PageReply = { ok: true; result: unknown } | { ok: false; error: string };

function idOf(tab: browser.tabs.Tab): number {
  if (tab.id === undefined) throw new Error("The tab has no id.");
  return tab.id;
}

const notAPage = (tab: browser.tabs.Tab): string => `Refusing to use ${originOf(tab.url) ? `a page Firefox protects (${originOf(tab.url)})` : siteLabel(undefined)}.`;

function isPrivileged(url: string | undefined): boolean {
  if (!url) return true;
  if (/^(about|moz-extension|view-source|chrome|resource|jar|data):/i.test(url)) return true;
  try {
    const h = new URL(url).hostname;
    if (h === "addons.mozilla.org" || h === "accounts-static.cdn.mozilla.net" || h === "support.mozilla.org") return true;
  } catch { return true; }
  return false;
}

async function resolveTab(tabId?: number): Promise<browser.tabs.Tab> {
  if (tabId != null) return browser.tabs.get(tabId);
  let [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) [tab] = await browser.tabs.query({ active: true });
  if (!tab) throw new Error("No active tab found.");
  return tab;
}

function waitForComplete(tabId: number, timeoutMs = 15000, sawLoadingInitially = false): Promise<boolean> {
  return new Promise((resolve) => {
    let sawLoading = sawLoadingInitially;
    const done = (timedOut: boolean): void => {
      clearTimeout(timer);
      clearInterval(poll);
      browser.tabs.onUpdated.removeListener(onUpd);
      resolve(timedOut);
    };
    const onUpd = (id: number, info: { status?: string }): void => {
      if (id !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      if (info.status === "complete" && sawLoading) done(false);
    };
    browser.tabs.onUpdated.addListener(onUpd);
    // Fallback poll: catches fast loads and same-document navigations.
    const started = Date.now();
    const poll = setInterval(async () => {
      try {
        const t = await browser.tabs.get(tabId);
        if (t.status === "loading") sawLoading = true;
        if (t.status === "complete" && (sawLoading || Date.now() - started > 1500)) done(false);
      } catch { done(false); }
    }, 250);
    const timer = setTimeout(() => done(true), timeoutMs);
  });
}

async function pageTab(tabId?: number): Promise<browser.tabs.Tab> {
  const tab = await resolveTab(tabId);
  if (isPrivileged(tab.url)) throw new Error(notAPage(tab));
  return tab;
}

async function ensureHooks(tab: browser.tabs.Tab): Promise<void> {
  const id = idOf(tab);
  const [loaded] = await browser.tabs.executeScript(id, { code: "!!window.__claudeHooksLoaded", runAt: "document_start" }).catch(() => [true]);
  if (!loaded) await browser.tabs.executeScript(id, { file: "hooks.js", runAt: "document_start" }).catch(() => {});
}

async function ensureContent(tab: browser.tabs.Tab): Promise<void> {
  const id = idOf(tab);
  const [loaded] = await browser.tabs.executeScript(id, { code: "!!window.__claudeBridgeLoaded", runAt: "document_start" })
    .catch((e: Error) => { throw new Error(`Cannot access this page (${siteLabel(originOf(tab.url))}): ${e.message}`); });
  if (loaded) return;
  await browser.tabs.executeScript(id, { file: "overlay.js", runAt: "document_idle" });
  await browser.tabs.executeScript(id, { file: "content.js", runAt: "document_idle" });
}

// Commands that deliver input to the page. The page re-checks the host right before acting.
const INPUT_CMDS: ReadonlySet<string> = new Set(["click", "type", "key", "form_input", "scroll", "hover", "drag", "file_upload"]);

async function content(tabId: number | undefined, cmd: string, args: CmdArgs): Promise<{ tab: browser.tabs.Tab; result: unknown }> {
  const tab = await pageTab(tabId);
  await ensureContent(tab);
  let expectHost: string | undefined;
  if (INPUT_CMDS.has(cmd)) {
    // "" is a real value (it matches no page). Only an absent pin is re-read, right before acting.
    expectHost = typeof args._expectHost === "string" ? args._expectHost : undefined;
    if (expectHost === undefined) {
      const fresh = await browser.tabs.get(idOf(tab));
      expectHost = isPrivileged(fresh.url) ? undefined : originOf(fresh.url);
      if (expectHost === undefined) throw new Error(`Nothing was done: this tab is blank or not an ordinary web page. Open a page first.`);
    }
  }
  if (askBeforeActing) {
    // Last look before the page is touched: still approved, and the page script will check it is on this very site.
    const fresh = await browser.tabs.get(idOf(tab));
    const site = originOf(fresh.url);
    if (!mayUse(fresh) || (expectHost !== undefined && expectHost !== site)) throw new Error(refusalFor("moved", expectHost ?? originOf(tab.url)));
    expectHost = site;
  }
  const sent = expectHost !== undefined ? { ...args, _expectHost: expectHost } : args;
  const res = (await browser.tabs.sendMessage(idOf(tab), { __claude: true, cmd, args: sent }, { frameId: 0 })) as PageReply | undefined;
  if (!res) throw new Error("No response from page.");
  if (!res.ok) throw new Error(res.error);
  return { tab, result: res.result };
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const ZOOM_MAX_SIDE = 1568;
const ZOOM_TARGET_SIDE = 1000;

interface Viewport { width: number; height: number; dpr: number; scrollX: number; scrollY: number }

// Makes sure the page script is loaded and hides its overlay for the capture. The tab stays where it is.
async function readyForCapture(tabId: number | undefined): Promise<Viewport & { tab: browser.tabs.Tab }> {
  const tab = await pageTab(tabId);
  await ensureContent(tab);
  const vp = (await browser.tabs.sendMessage(idOf(tab), { __claude: true, cmd: "viewport", args: askBeforeActing ? { _expectHost: originOf(tab.url) } : {} }, { frameId: 0 })) as PageReply | undefined;
  if (!vp || !vp.ok) throw new Error((vp && !vp.ok && vp.error) || "Could not read viewport size.");
  return { tab, ...(vp.result as Viewport) };
}

// A navigation mid-capture would show another page.
async function assertUnchanged(before: browser.tabs.Tab): Promise<void> {
  const now = await browser.tabs.get(idOf(before)).catch(() => null);
  if (!now || now.url !== before.url) throw new Error("The tab changed during the screenshot. Try again.");
}

// Frames that can't be reached are simply missing from the answer, and get covered whole.
async function scanFrames(tab: browser.tabs.Tab): Promise<FrameScan[]> {
  const id = idOf(tab);
  const run = async (allFrames: boolean): Promise<FrameScan[]> => {
    const where = { allFrames, matchAboutBlank: true, runAt: "document_start" as const };
    await browser.tabs.executeScript(id, { file: "scan.js", ...where });
    return ((await browser.tabs.executeScript(id, { code: "window.__claudeScan()", ...where })) as (FrameScan | undefined)[]).filter((s): s is FrameScan => !!s);
  };
  return run(true).catch(() => run(false)).catch(() => []);
}

const CAPTURE_TRIES = 3;

// Captures the tab, and says which parts to paint over. The fields are measured before and after: if they can't be
// placed, or the page scrolled in between, the picture is thrown away.
async function capture(tab: browser.tabs.Tab, options: browser.extensionTypes.ImageDetails): Promise<{ bmp: ImageBitmap; boxes: Box[] }> {
  for (let i = 0; i < CAPTURE_TRIES; i++) {
    const before = await scanFrames(tab);
    const dataUrl = await browser.tabs.captureTab(idOf(tab), options);
    const after = await scanFrames(tab);
    await assertUnchanged(tab);
    const [a, b] = [before, after].map((s) => s.find((f) => f.frame === 0));
    const [was, is] = [coverBoxes(before), coverBoxes(after)];
    if (!a || !b || !was || !is) continue;
    if (a.doc !== b.doc || (askBeforeActing && a.origin !== originOf(tab.url))) throw new Error("The tab changed during the screenshot. Try again.");
    const boxes = [...was, ...is];
    if (boxes.length && (!sameLayout(a, b) || a.scale !== 1)) continue;
    return { bmp: await createImageBitmap(await (await fetch(dataUrl)).blob()), boxes };
  }
  throw new Error("No screenshot was taken: the page has password or payment fields that couldn't be hidden reliably (it was moving, zoomed in with a pinch, or couldn't be inspected). Try again, or use read_page.");
}

async function paint(bmp: ImageBitmap, boxes: Box[], region: Box, width: number, height: number): Promise<string> {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, width, height);
  ctx.fillStyle = "#777";
  for (const b of boxes) ctx.fillRect(...toImage(b, region, width / region.width, height / region.height));
  return blobToBase64(await canvas.convertToBlob({ type: "image/png" }));
}

function sendToPage(tab: browser.tabs.Tab, cmd: string, args: unknown): void {
  browser.tabs.sendMessage(idOf(tab), { __claude: true, cmd, args }, { frameId: 0 }).catch(() => {});
}

// The user's containers; empty when containers are switched off (query throws, or returns false on old Firefox).
async function containers(): Promise<ContainerInfo[]> {
  try {
    const list = (await browser.contextualIdentities.query({})) as browser.contextualIdentities.ContextualIdentity[] | false;
    return list ? list.map((c) => ({ cookieStoreId: c.cookieStoreId, name: c.name, color: c.color, icon: c.icon })) : [];
  } catch {
    return [];
  }
}

// ---------------- commands ----------------
type Command = (args: CmdArgs) => Promise<unknown>;

const commands: Record<string, Command> = {
  async tabs_list() {
    const [tabs, boxes] = await Promise.all([browser.tabs.query({}), containers()]);
    return tabs.map((t) => {
      const container = containerName(boxes, t.cookieStoreId);
      return { tabId: t.id, ...tabInfo(t), active: t.active, windowId: t.windowId, ...(container ? { container } : {}) };
    });
  },

  async containers_list() {
    return (await containers()).map(({ name, color, icon, cookieStoreId }) => ({ name, color, icon, cookieStoreId }));
  },

  async tab_host({ tabId }) {
    const tab = await resolveTab(tabId);
    return { tabId: idOf(tab), origin: originOf(tab.url) ?? null };
  },

  async tab_open({ url, container, new_window, window_title, active: front }) {
    const safe = webUrlOrThrow(url);
    const preface = typeof window_title === "string" ? window_title.replace(/[\r\n]+/g, " ").slice(0, 60) : "";
    if (preface && new_window !== true) throw new Error("window_title only works together with new_window: true.");
    const box = typeof container === "string" && container.trim() ? pickContainer(await containers(), container) : undefined;
    const store = box ? { cookieStoreId: box.cookieStoreId } : {};
    if (autoAllowOpened) approvals.opened(safe);
    let t: browser.tabs.Tab;
    const { allowWindows = false } = (await browser.storage.local.get("allowWindows")) as { allowWindows?: boolean };
    const inWindow = new_window === true && allowWindows === true;
    const behind = front !== true && !inWindow; // the user keeps the tab they are on
    if (inWindow) {
      // titlePreface goes before the page title, so window managers can match the window (e.g. a Hyprland windowrule on title).
      const win = await browser.windows.create({ url: safe, focused: true, ...store, ...(preface ? { titlePreface: preface } : {}) });
      // The new tab is the window's active one. Not tabs[0]: browsers that sync tabs across windows (Zen) put the user's
      // own tabs first, and granting those would let Claude act in a tab the user opened.
      const [active] = await browser.tabs.query({ windowId: win.id, active: true });
      const only = win.tabs?.length === 1 ? win.tabs[0] : undefined;
      const opened = active ?? only;
      if (!opened) throw new Error("Firefox opened the window but didn't say which tab is new. Use tabs_list to find it.");
      t = opened;
    } else {
      t = await browser.tabs.create({ url: safe, active: !behind, ...store });
    }
    const id = idOf(t);
    approvals.own(id);
    if (!behind) await browser.windows.update(t.windowId!, { focused: true }).catch(() => {});
    const timedOut = await waitForComplete(id);
    const now = await browser.tabs.get(id);
    if (mayUse(now)) markActive(id);
    const boxName = box ? containerName(await containers(), now.cookieStoreId) : undefined;
    const notes = [...(new_window === true && !inWindow ? ["new windows are switched off in the add-on's Options, so this is a tab"] : []), ...(behind ? ["opened in the background; pass this tabId to later calls"] : []), ...(timedOut ? ["load not complete after 15 s"] : [])];
    return {
      tabId: id, ...tabInfo(now), windowId: now.windowId,
      ...(boxName ? { container: boxName } : {}), ...(inWindow ? { newWindow: true } : {}),
      ...(notes.length ? { note: notes.join("; ") } : {}),
    };
  },

  async tab_select({ tabId }) {
    const t = await browser.tabs.update(tabId as number, { active: true });
    await browser.windows.update(t!.windowId!, { focused: true }).catch(() => {});
    return { tabId: t!.id, ...tabInfo(t!) };
  },

  async tab_close({ tabId }) {
    await browser.tabs.remove(tabId as number);
    return { closed: tabId };
  },

  async navigate({ url, tabId }) {
    const tab = await resolveTab(tabId);
    const id = idOf(tab);
    const target = String(url).trim();
    const next = target === "back" || target === "forward" ? target : webUrlOrThrow(target);
    if (autoAllowOpened && approvals.isOwn(id) && next !== "back" && next !== "forward") approvals.opened(next);
    const wait = waitForComplete(id);
    if (next === "back") await browser.tabs.goBack(id);
    else if (next === "forward") await browser.tabs.goForward(id);
    else await browser.tabs.update(id, { url: next });
    const timedOut = await wait;
    const now = await browser.tabs.get(id);
    if (mayUse(now)) markActive(id);
    return { tabId: now.id, ...tabInfo(now), ...(timedOut ? { note: "load not complete after 15 s. If Firefox is asking 'Leave page?', the user has unsaved changes there; ask them." } : {}) };
  },

  async screenshot({ tabId }) {
    const { tab, width, height } = await readyForCapture(tabId);
    await sleep(60);
    const { bmp, boxes } = await capture(tab, { format: "png" });
    const data = await paint(bmp, boxes, { x: 0, y: 0, width, height }, width, height);
    return { data, width, height, tabId: tab.id, url: tab.url };
  },

  async zoom({ tabId, x, y, width, height, scale }) {
    const { tab, width: vw, height: vh, dpr, scrollX, scrollY } = await readyForCapture(tabId);
    const left = Math.min(Math.max(Math.round(x as number), 0), vw);
    const top = Math.min(Math.max(Math.round(y as number), 0), vh);
    const w = Math.min(Math.round(width as number), vw - left);
    const h = Math.min(Math.round(height as number), vh - top);
    if (w < 1 || h < 1) throw new Error(`The region is outside the ${vw}x${vh} viewport.`);
    const fit = Math.min(Math.max(ZOOM_TARGET_SIDE / Math.max(w, h), dpr), 4);
    const px = Math.min((scale as number | undefined) ?? fit, ZOOM_MAX_SIDE / Math.max(w, h));
    await sleep(60);
    // rect is relative to the document, not the viewport
    const { bmp, boxes } = await capture(tab, {
      format: "png", rect: { x: left + scrollX, y: top + scrollY, width: w, height: h }, scale: px,
    });
    const region = { x: left, y: top, width: w, height: h };
    const data = await paint(bmp, boxes, region, bmp.width, bmp.height);
    sendToPage(tab, "flash_region", region);
    return { data, region, outWidth: bmp.width, outHeight: bmp.height, tabId: tab.id, url: tab.url };
  },

  async resize_window({ tabId, width, height }) {
    const tab = await resolveTab(tabId);
    const winId = tab.windowId!;
    const before = await browser.windows.get(winId);
    await browser.windows.update(winId, { state: "normal", width: width as number, height: height as number });
    await sleep(300);
    const after = await browser.windows.get(winId);
    const size = (w: browser.windows.Window): string => `${w.width}x${w.height}`;
    const [viewport] = await browser.tabs.executeScript(idOf(tab), { code: "innerWidth + 'x' + innerHeight" }).catch(() => [undefined]);
    return {
      windowId: winId, requested: `${width}x${height}`, window: size(after), viewport: viewport ?? "unknown",
      previous: size(before), ...(before.state !== "normal" ? { previousState: before.state } : {}),
      ...(size(after) !== `${width}x${height}` ? { note: "the window manager ignored the size" } : {}),
    };
  },

  async read_console_messages({ tabId, ...query }) {
    const tab = await pageTab(tabId);
    if (tab.incognito) throw new Error("Console capture is off in private windows.");
    await ensureHooks(tab);
    const text = await browser.tabs.sendMessage(idOf(tab), { __claudeHooks: true, cmd: "console_read", args: askBeforeActing ? { ...query, _expectHost: originOf(tab.url) } : query }, { frameId: 0 }) as string | undefined;
    if (typeof text !== "string") throw new Error("Console capture is not running on this page. Reload the tab and try again.");
    return text;
  },

  async read_network_requests({ tabId, clear, ...query }) {
    const tab = await pageTab(tabId);
    const q = query as NetworkQuery;
    const problem = q.status ? statusProblem(q.status) : "";
    if (problem) throw new Error(problem);
    const text = netLog.read(idOf(tab), tab.url ?? "", q, askBeforeActing ? originOf(tab.url) : undefined);
    if (clear) netLog.clear(idOf(tab));
    return text;
  },

  async file_upload(args) {
    const { localEnabled = false, uploadsEnabled = false } = (await browser.storage.local.get(["localEnabled", "uploadsEnabled"])) as { localEnabled?: boolean; uploadsEnabled?: boolean };
    if (!localEnabled || !uploadsEnabled) throw new Error("File uploads are off. The user can allow them in the Latchkey add-on's Options page, under Local folders.");
    const files = await loadUploads(args.files);
    return (await content(args.tabId, "file_upload", { ...args, files })).result;
  },

  // Local folders: off unless the user turns them on, and only the folders the user typed into Options.
  async local_config() {
    const { localEnabled = false, localFolders = [], uploadsEnabled = false } = (await browser.storage.local.get(["localEnabled", "localFolders", "uploadsEnabled"])) as { localEnabled?: boolean; localFolders?: string[]; uploadsEnabled?: boolean };
    return { enabled: !!localEnabled, folders: localEnabled ? localFolders : [], uploads: !!localEnabled && !!uploadsEnabled };
  },
};

// Page-level commands handled by content.ts
for (const c of ["read_page", "get_page_text", "find", "click", "type", "key", "scroll", "form_input", "hover", "drag"]) {
  commands[c] = async (args) => (await content(args.tabId, c, args)).result;
}

// The log keeps sites, not full addresses, which can hold private details.
function siteOnly(url: string): string {
  try { return originOf(webUrlOrThrow(url)) ?? ""; } catch { return /^(back|forward)$/.test(url.trim()) ? url.trim() : ""; }
}

function summarize(cmd: string, args: CmdArgs, result: unknown): string {
  const a = { ...args };
  if (typeof a.text === "string") a.text = `(${a.text.length} characters)`; // never store what was typed
  delete a._expectHost;
  if (typeof a.url === "string") a.url = siteOnly(a.url);
  if (Array.isArray(a.files)) a.files = a.files.map((f: { name?: string; size?: number }) => `${f.name} (${f.size} bytes)`); // names and sizes only, never addresses or contents
  let s = JSON.stringify(a);
  if (s === "{}") s = "";
  if (cmd === "zoom" && result) s += ` → ${(result as { outWidth: number }).outWidth}x${(result as { outHeight: number }).outHeight}`;
  if (cmd === "screenshot" && result) s += ` → ${(result as { width: number }).width}x${(result as { height: number }).height}`;
  return s.slice(0, 200);
}

const NO_TAB_CMDS: ReadonlySet<string> = new Set(["tabs_list", "containers_list", "tab_host", "local_config", "tab_open", "tab_close"]);

async function handleRequest(msg: { id: number; cmd: string; args?: CmdArgs }): Promise<void> {
  const { id, cmd, args = {} } = msg;
  const replyPort = port;
  const reply = (body: { ok: true; result: unknown } | { ok: false; error: string }): void => { if (replyPort && port === replyPort) replyPort.postMessage({ id, ...body }); };
  if (!enabled) { reply({ ok: false, error: "Latchkey is switched off in Firefox." }); return; }
  const refused = stopRefusal(stopped, cmd);
  if (refused) { reply({ ok: false, error: refused }); return; }
  // The tab is looked up once. Later steps use its id, so switching tabs can't redirect the command.
  const t = await resolveTab(args.tabId).catch(() => null);
  let url = originOf(t?.url) ?? "";
  const pinned = t?.id !== undefined && !NO_TAB_CMDS.has(cmd) ? { ...args, tabId: t.id } : args;
  const priv = !!t?.incognito;
  if (priv) url = "private window";
  try {
    const fn = Object.hasOwn(commands, cmd) ? commands[cmd] : null;
    if (!fn) throw new Error(`Unknown command: ${cmd}`);
    const pass = await ensureApproved(cmd, t);
    if (t?.id !== undefined && INPUT_CMDS.has(cmd)) markActive(t.id);
    let raw = await fn(pinned);
    if (t?.id !== undefined && INPUT_CMDS.has(cmd) && !stopped) {
      const now = await browser.tabs.get(t.id).catch(() => null);
      if (now && mayUse(now)) markActive(t.id); // the time counts from the end of the action
    }
    if (pass && !FREE_IN_OWN_TAB.has(cmd) && !(await stillApproved(pass))) {
      if (READING_TAB.has(cmd)) throw new Error(refusalFor("moved", pass.site));
      const now = await browser.tabs.get(pass.tabId).catch(() => null);
      raw = `Done. The tab ${now ? `is now on ${siteLabel(originOf(now.url))}` : "has closed"}, and the permission for ${siteLabel(pass.site)} no longer covers it.`;
    }
    const result = NO_TAB_CMDS.has(cmd) || t?.id === undefined ? raw : withDialogs(await browser.tabs.get(t.id).catch(() => null), raw);
    if (stopRefusal(stopped, cmd)) throw new Error(STOPPED_MESSAGE);
    if (cmd !== "local_config" && cmd !== "tab_host") audit({ time: new Date().toISOString(), cmd, url, summary: priv ? "private window" : summarize(cmd, args, result) });
    reply({ ok: true, result });
  } catch (e) {
    const error = stopRefusal(stopped, cmd) ?? ((e as Error)?.message || String(e));
    audit({ time: new Date().toISOString(), cmd, url, summary: priv ? "private window" : `ERROR: ${error}`.slice(0, 200) });
    reply({ ok: false, error });
  }
}

// ---------------- popup messaging ----------------
interface HookMessage { type?: string; allow?: unknown; tabId?: unknown; action?: unknown; kind?: unknown; message?: unknown; label?: unknown; site?: unknown }

// tabId is left out when the OK covers a site in all of Claude's own tabs. The title is for the user's eyes only.
interface PermissionLine { tabId?: number; site: string; title: string; own?: boolean }

async function titleOf(id: number): Promise<string> {
  const t = await browser.tabs.get(id).catch(() => null);
  return !t ? "" : t.incognito ? "Private window" : (t.title || "").slice(0, 80);
}

async function permissions(): Promise<{ ask: boolean; auto: boolean; allowed: PermissionLine[]; pending: PermissionLine[] }> {
  const allowed: PermissionLine[] = [];
  for (const [id, site] of approvals.tabs()) {
    const t = await browser.tabs.get(id).catch(() => null);
    if (t && approvals.check(id, t.url)) allowed.push({ tabId: id, site, title: await titleOf(id) });
  }
  for (const site of approvals.sites()) allowed.push({ site, title: "" });
  const pending = await Promise.all(prompter.pending().map(async (q) => ({ tabId: q.tabId, site: siteLabel(q.site), title: await titleOf(q.tabId), own: approvals.isOwn(q.tabId) })));
  return { ask: askBeforeActing, auto: autoAllowOpened, allowed, pending };
}

const isKind = (v: unknown): v is DialogKind => v === "alert" || v === "confirm" || v === "prompt";

browser.runtime.onMessage.addListener((msg: HookMessage | undefined, sender: browser.runtime.MessageSender) => {
  if (!msg) return undefined;
  const tabId = sender.tab?.id;
  if (msg.type === "dialogs_query") return Promise.resolve(tabId === undefined || !enabled || (askBeforeActing && !approvals.check(tabId, senderUrl(sender))) ? { until: 0, mode: dialogMode, private: !!sender.tab?.incognito } : { ...dialogState(tabId), private: !!sender.tab?.incognito });
  if (msg.type === "dialog") {
    if (tabId !== undefined && isKind(msg.kind) && typeof msg.message === "string" && typeof msg.label === "string") {
      queueDialog(tabId, originOf(senderUrl(sender)), { kind: msg.kind, message: msg.message.slice(0, MESSAGE_MAX), label: msg.label.slice(0, 120) });
    }
    return undefined;
  }
  if (msg.type === "bar_query") return Promise.resolve(tabId === undefined ? { until: 0, stopped, ask: null } : barState(tabId));
  if (msg.type === "ask_answer") {
    const id = tabId === undefined ? (typeof msg.tabId === "number" ? msg.tabId : undefined) : !prompter.has(tabId) && visitor?.host === tabId ? visitor.about : tabId;
    if (enabled && id !== undefined && typeof msg.site === "string" && typeof msg.allow === "boolean") prompter.answer(id, msg.site, msg.allow);
    return Promise.resolve(true);
  }
  if (msg.type === "revoke") {
    if (tabId === undefined && typeof msg.site === "string") revoke(typeof msg.tabId === "number" ? msg.tabId : undefined, msg.site);
    return Promise.resolve(true);
  }
  if (msg.type === "permissions") return tabId === undefined ? permissions() : undefined;
  if (msg.type === "control") {
    if (enabled && isStopAction(msg.action)) setStopped(applyStopAction(stopped, msg.action));
    return Promise.resolve(currentStatus());
  }
  if (msg.type === "status") return Promise.resolve(currentStatus());
  if (msg.type === "retry") {
    if (enabled && !port) { backoff = 1000; connect(); }
    return Promise.resolve(currentStatus());
  }
  return undefined;
});

// ---------------- first install: open the setup page ----------------
browser.runtime.onInstalled.addListener(({ reason }) => {
  // Not when the helper already answers: a temporary add-on is installed anew each time Firefox starts.
  if (reason === "install") setTimeout(() => { if (!connected) browser.tabs.create({ url: browser.runtime.getURL("setup.html") }); }, 4000);
});

// ---------------- start ----------------
(async () => {
  await loadSettings();
  await syncHooks().catch(() => {});
  syncNetwork();
  setBadge();
  connect();
})();
