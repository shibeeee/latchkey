// A stand-in for the parts of Firefox that background.ts uses, so its commands can be driven end to end:
// a request goes in through the native port, the answer comes back out of it.
import { originOf } from "../src/lib/origin";

type Fn = (...a: never[]) => unknown;

function event() {
  const fns = new Set<Fn>();
  return {
    addListener: (f: Fn) => { fns.add(f); },
    removeListener: (f: Fn) => { fns.delete(f); },
    hasListener: (f: Fn) => fns.has(f),
    emit: (...a: unknown[]): unknown[] => [...fns].map((f) => (f as (...x: unknown[]) => unknown)(...a)),
  };
}

export interface FakeTab { id: number; url: string; title: string; active: boolean; windowId: number; status: string; incognito: boolean; openerTabId?: number; cookieStoreId?: string }
export interface Reply { id: number; ok: boolean; result?: unknown; error?: string }
type PageMessage = { cmd?: string; args?: Record<string, unknown>; __claude?: boolean; __claudeBar?: boolean; __claudeHooks?: boolean; [k: string]: unknown };

let copies = 0;

export async function startBackground(settings: Record<string, unknown> = {}) {
  const tabs = new Map<number, FakeTab>();
  const store: Record<string, unknown> = { ...settings };
  const sent: { tabId: number; msg: PageMessage }[] = [];
  const replies = new Map<number, (r: Reply) => void>();
  const toHost: Record<string, unknown>[] = [];
  const captures: number[] = [];
  const focused: number[] = [];
  const ev = {
    updated: event(), activated: event(), created: event(), removed: event(), stored: event(), message: event(), installed: event(),
    before: event(), redirect: event(), completed: event(), failed: event(), portMessage: event(), portGone: event(),
  };
  let nextTab = 100;
  let nextId = 1;

  // What the page script answers. Tests replace it to move the tab, press Stop and so on in the middle of a command.
  const page: { answer: (tabId: number, msg: PageMessage) => unknown; scan: (tabId: number) => unknown[]; redirects: Map<string, string> } = {
    answer: (tabId, msg) => ({ ok: true, result: `${msg.cmd} on ${tabs.get(tabId)?.url}` }),
    scan: (tabId) => [{ frame: 0, doc: "d1", origin: originOf(tabs.get(tabId)?.url), scale: 1, width: 100, height: 50, scrollX: 0, scrollY: 0, secret: false, boxes: [], frames: [] }],
    redirects: new Map(),
  };

  function get(id: number): FakeTab {
    const t = tabs.get(id);
    if (!t) throw new Error(`Invalid tab ID: ${id}`);
    return t;
  }

  function moveTo(id: number, url: string): void {
    const t = get(id);
    t.url = url;
    t.title = `Secret title of ${url}`;
    ev.updated.emit(id, { url, status: "loading" }, { ...t });
  }

  function load(id: number, url: string): void {
    const t = get(id);
    t.status = "loading";
    ev.updated.emit(id, { status: "loading" }, { ...t });
    setTimeout(() => {
      if (!tabs.has(id)) return;
      moveTo(id, url);
      const next = page.redirects.get(url);
      if (next) moveTo(id, next);
      t.status = "complete";
      ev.updated.emit(id, { status: "complete" }, { ...t });
    }, 1);
  }

  function addTab(url: string, over: Partial<FakeTab> = {}): FakeTab {
    const t: FakeTab = { id: nextTab++, url, title: `Secret title of ${url}`, active: false, windowId: 1, status: "complete", incognito: false, ...over };
    if (t.active) for (const o of tabs.values()) o.active = false;
    tabs.set(t.id, t);
    ev.created.emit({ ...t });
    return t;
  }

  const port = {
    onMessage: ev.portMessage, onDisconnect: ev.portGone, disconnect() {},
    postMessage(m: Record<string, unknown>) {
      toHost.push(m);
      if (typeof m.id === "number") { replies.get(m.id)?.(m as unknown as Reply); replies.delete(m.id); }
    },
  };

  const fake = {
    browserAction: { setBadgeText() {}, setBadgeBackgroundColor() {}, setBadgeTextColor() {}, setTitle() {}, setIcon: async () => {} },
    contentScripts: { register: async () => ({ unregister: async () => {} }) },
    contextualIdentities: { query: async () => [] },
    runtime: { connectNative: () => port, getManifest: () => ({ version: "0" }), getURL: (p: string) => p, onMessage: ev.message, onInstalled: ev.installed, lastError: null },
    storage: {
      local: {
        get: async (k: string | string[]) => Object.fromEntries([k].flat().filter((n) => n in store).map((n) => [n, store[n]])),
        set: async (o: Record<string, unknown>) => {
          Object.assign(store, o);
          await Promise.all(ev.stored.emit(Object.fromEntries(Object.entries(o).map(([n, v]) => [n, { newValue: v }])), "local"));
        },
        remove: async () => {},
      },
      onChanged: ev.stored,
    },
    webRequest: { onBeforeRequest: ev.before, onBeforeRedirect: ev.redirect, onCompleted: ev.completed, onErrorOccurred: ev.failed },
    windows: { update: async (id: number, o: { focused?: boolean }) => { if (o.focused) focused.push(id); return {}; }, get: async () => ({ width: 800, height: 600, state: "normal" }), create: async (o: { url: string }) => { const t = addTab("about:blank", { active: true, windowId: 2 }); load(t.id, o.url); return { id: 2, tabs: [{ ...t }] }; } },
    tabs: {
      onUpdated: ev.updated, onActivated: ev.activated, onCreated: ev.created, onRemoved: ev.removed,
      get: async (id: number) => ({ ...get(id) }),
      query: async (q: { active?: boolean; windowId?: number }) => [...tabs.values()].filter((t) => (q.active === undefined || t.active === q.active) && (q.windowId === undefined || t.windowId === q.windowId)).map((t) => ({ ...t })),
      create: async (o: { url: string; active?: boolean }) => { const t = addTab("about:blank", { active: o.active !== false }); load(t.id, o.url); return { ...t }; },
      update: async (id: number, o: { url?: string; active?: boolean }) => {
        const t = get(id);
        if (o.active) { for (const x of tabs.values()) x.active = false; t.active = true; }
        if (o.url) load(id, o.url);
        return { ...t };
      },
      remove: async (id: number) => { tabs.delete(id); ev.removed.emit(id, {}); },
      executeScript: async (id: number, o: { code?: string; allFrames?: boolean }) => (o.allFrames && o.code ? page.scan(id) : [true]),
      captureTab: async (id: number) => { captures.push(id); return "data:image/png;base64,UE5H"; },
      captureVisibleTab: async () => { captures.push(-1); return "data:image/png;base64,UE5H"; },
      sendMessage: async (id: number, msg: PageMessage) => {
        get(id);
        sent.push({ tabId: id, msg });
        return msg.__claude || msg.__claudeHooks ? page.answer(id, msg) : undefined;
      },
    },
  };
  (globalThis as unknown as { browser: unknown }).browser = fake;

  await import(`../src/background.ts?copy=${++copies}`);
  await settle();
  ev.portMessage.emit({ type: "ready" });

  const fromUi = (msg: Record<string, unknown>, sender: Record<string, unknown> = {}): Promise<unknown> => Promise.resolve(ev.message.emit(msg, sender)[0]);

  return {
    tabs, sent, store, page, ev, captures, focused, nextTabId: () => nextTab, addTab, moveTo, load, fromUi, toHost,
    call(cmd: string, args: Record<string, unknown> = {}): Promise<Reply> {
      const id = nextId++;
      const answer = new Promise<Reply>((r) => replies.set(id, r));
      ev.portMessage.emit({ id, cmd, args });
      return answer;
    },
    pending: async () => ((await fromUi({ type: "permissions" })) as { pending: { tabId: number; site: string }[] }).pending,
    approved: async () => ((await fromUi({ type: "permissions" })) as { allowed: { site: string; tabId?: number }[] }).allowed,
    // Waits for the question, then answers it the way the popup does, for the site it showed.
    async answer(allow: boolean): Promise<{ tabId: number; site: string }> {
      for (let i = 0; i < 100; i++) {
        const [q] = ((await fromUi({ type: "permissions" })) as { pending: { tabId: number; site: string }[] }).pending;
        if (q) { await fromUi({ type: "ask_answer", tabId: q.tabId, site: q.site, allow }); return q; }
        await settle();
      }
      throw new Error("no question was asked");
    },
  };
}

export const settle = (ms = 2): Promise<void> => new Promise((r) => setTimeout(r, ms));
