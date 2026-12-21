import { beforeAll, expect, test } from "bun:test";
import { settle, startBackground } from "./fake-browser";

const READS: [string, Record<string, unknown>][] = [
  ["read_page", {}], ["get_page_text", {}], ["find", { query: "x" }], ["screenshot", {}], ["zoom", { x: 0, y: 0, width: 10, height: 10 }],
  ["read_console_messages", {}], ["read_network_requests", {}],
];

beforeAll(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.createImageBitmap = async () => ({ width: 100, height: 50 });
  g.OffscreenCanvas = class { getContext() { return { drawImage() {}, fillRect() {} }; } async convertToBlob() { return new Blob(["PNG"]); } };
  g.FileReader = class { result = ""; onload = () => {}; readAsDataURL() { this.result = "data:;base64,UE5H"; this.onload(); } };
});

async function start(settings = {}) {
  const b = await startBackground(settings);
  b.page.answer = (tabId, msg) => {
    if (msg.cmd === "viewport") return { ok: true, result: { width: 100, height: 50, dpr: 1, scrollX: 0, scrollY: 0 } };
    if (msg.cmd === "console_read") return `Console for ${b.tabs.get(tabId)!.url}`;
    return { ok: true, result: `${msg.cmd} on ${b.tabs.get(tabId)!.url}` };
  };
  return b;
}

const PRIVATE = /Secret title|\/account|id=42/;

test("every read of a tab the user opened asks first; Don't allow returns only the site", async () => {
  for (const [cmd, args] of READS) {
    const b = await start();
    const t = b.addTab("https://bank.test/account?id=42", { active: true });
    const r = b.call(cmd, { ...args, tabId: t.id });
    await b.answer(false);
    const reply = await r;
    expect(reply.ok, cmd).toBe(false);
    expect(reply.error, cmd).toContain("https://bank.test");
    expect(JSON.stringify(reply), cmd).not.toMatch(PRIVATE);
    expect(b.sent.filter((s) => s.msg.cmd === cmd || s.msg.cmd === "viewport" || s.msg.cmd === "console_read"), cmd).toEqual([]);
    expect(b.captures, cmd).toEqual([]);
  }
});

test("one OK covers reading and acting", async () => {
  const b = await start();
  const t = b.addTab("https://a.test/", { active: true });
  const first = b.call("read_page", { tabId: t.id });
  await b.answer(true);
  expect((await first).ok).toBe(true);
  for (const [cmd, args] of READS) expect((await b.call(cmd, { ...args, tabId: t.id })).ok, cmd).toBe(true);
  expect((await b.call("click", { ref: "r1", tabId: t.id })).ok).toBe(true);
});

test("tabs_list, tab_select, tab_open and navigate give only the site until it is approved", async () => {
  const b = await start();
  const t = b.addTab("https://bank.test/account?id=42", { active: true });
  b.addTab("about:preferences#privacy");
  const list = (await b.call("tabs_list")).result as Record<string, unknown>[];
  expect(list[0]).toEqual({ tabId: t.id, site: "https://bank.test", approved: false, active: true, windowId: 1 });
  expect(list[1]).toMatchObject({ site: "a page that isn't a website", approved: false });
  expect(JSON.stringify(list)).not.toMatch(/Secret title|\/account|id=42|preferences/);
  for (const [cmd, args] of [["tab_select", { tabId: t.id }], ["tab_open", { url: "https://a.test/account?id=42" }]] as const) {
    const r = await b.call(cmd, args);
    expect(r.ok, cmd).toBe(true);
    expect(JSON.stringify(r), cmd).not.toMatch(PRIVATE);
  }
  const { tabId } = (await b.call("tab_open", { url: "https://a.test/" })).result as { tabId: number };
  const nav = await b.call("navigate", { tabId, url: "https://b.test/account?id=42" });
  expect(nav.result).toMatchObject({ tabId, site: "https://b.test", approved: false });
  expect(JSON.stringify(nav)).not.toMatch(PRIVATE);

  const r = b.call("read_page", { tabId: t.id });
  await b.answer(true);
  await r;
  expect(((await b.call("tabs_list")).result as Record<string, unknown>[])[0]).toMatchObject({ approved: true, url: t.url, title: t.title });
});

test("errors on protected and blank pages don't give the address", async () => {
  const b = await start();
  for (const url of ["about:logins#secret", "file:///C:/Users/me/account.html", "https://addons.mozilla.org/account?id=42"]) {
    const t = b.addTab(url, { active: true });
    for (const cmd of ["read_page", "click"]) {
      const r = await b.call(cmd, { tabId: t.id });
      expect(r.ok, url).toBe(false);
      expect(r.error, url).not.toMatch(/secret|account|Users/);
    }
  }
});

test("a page that changes site during a read returns nothing, even if it comes back", async () => {
  for (const [cmd, args] of READS.filter(([c]) => c !== "read_network_requests")) {
    for (const back of [false, true]) {
      const b = await start();
      const t = b.addTab("https://a.test/", { active: true });
      const ok = b.call("find", { query: "x", tabId: t.id });
      await b.answer(true);
      await ok;
      const usual = b.page.answer;
      b.page.answer = (id, msg) => {
        const out = usual(id, msg);
        b.moveTo(t.id, "https://bank.test/account");
        if (back) b.moveTo(t.id, "https://a.test/");
        return out;
      };
      const r = await b.call(cmd, { ...args, tabId: t.id });
      expect(r.ok, `${cmd} ${back}`).toBe(false);
      expect(JSON.stringify(r), cmd).not.toMatch(PRIVATE);
    }
  }
});

test("a revoke during a read returns nothing", async () => {
  const b = await start();
  const t = b.addTab("https://a.test/", { active: true });
  const ok = b.call("find", { query: "x", tabId: t.id });
  await b.answer(true);
  await ok;
  b.page.answer = async (_id, msg) => {
    if (msg.cmd === "read_page") await b.fromUi({ type: "revoke", tabId: t.id, site: "https://a.test" });
    return { ok: true, result: "private words" };
  };
  const r = await b.call("read_page", { tabId: t.id });
  expect(r.ok).toBe(false);
  expect(JSON.stringify(r)).not.toContain("private words");
});

test("Stop during a read returns nothing", async () => {
  const b = await start();
  const t = b.addTab("https://a.test/", { active: true });
  const ok = b.call("find", { query: "x", tabId: t.id });
  await b.answer(true);
  await ok;
  b.page.answer = async () => { await b.fromUi({ type: "control", action: "stop" }); return { ok: true, result: "private words" }; };
  const r = await b.call("read_page", { tabId: t.id });
  expect(r).toMatchObject({ ok: false, error: expect.stringContaining("pressed Stop") });
});

test("an action that leaves the site reports that it worked, without anything from the new page", async () => {
  const b = await start();
  const t = b.addTab("https://a.test/", { active: true });
  const ok = b.call("find", { query: "x", tabId: t.id });
  await b.answer(true);
  await ok;
  b.page.answer = (_id, msg) => { if (msg.cmd === "click") b.moveTo(t.id, "https://bank.test/account"); return { ok: true, result: "clicked" }; };
  const r = await b.call("click", { ref: "r1", tabId: t.id });
  expect(r.ok).toBe(true);
  expect(r.result).toContain("https://bank.test");
  expect(JSON.stringify(r)).not.toMatch(PRIVATE);
});

test("queued pop-up dialog text is dropped when the tab leaves the site, and never rides on other commands", async () => {
  const b = await start();
  const t = b.addTab("https://a.test/", { active: true });
  const ok = b.call("click", { ref: "r1", tabId: t.id });
  await b.answer(true);
  await ok;
  const dialog = () => b.fromUi({ type: "dialog", kind: "alert", message: "balance 1234", label: "dismissed" }, { tab: { ...b.tabs.get(t.id)! }, url: b.tabs.get(t.id)!.url, frameId: 0 });
  void dialog();
  expect(JSON.stringify(await b.call("tabs_list"))).not.toContain("balance");
  expect(JSON.stringify(await b.call("tab_select", { tabId: t.id }))).toContain("balance 1234");
  void dialog();
  b.moveTo(t.id, "https://b.test/");
  const list = [await b.call("tabs_list"), await b.call("tab_select", { tabId: t.id })];
  const other = b.call("read_page", { tabId: t.id });
  await b.answer(true);
  list.push(await other);
  expect(JSON.stringify(list)).not.toContain("balance");
});

test("the network log keeps out addresses that belong to another site", async () => {
  const b = await start();
  const t = b.addTab("https://a.test/", { active: true });
  const ev = (o: Record<string, unknown>) => ({ tabId: t.id, method: "GET", timeStamp: 1, frameAncestors: [], ...o });
  b.ev.before.emit(ev({ requestId: "1", type: "main_frame", url: "https://old.test/account?x=1" }));
  b.ev.redirect.emit(ev({ requestId: "1", type: "main_frame", url: "https://old.test/account?x=1", statusCode: 302, redirectUrl: "https://a.test/" }));
  b.ev.before.emit(ev({ requestId: "1", type: "main_frame", url: "https://a.test/" }));
  b.ev.before.emit(ev({ requestId: "2", type: "xmlhttprequest", url: "https://api.test/ok", documentUrl: "https://a.test/" }));
  b.ev.before.emit(ev({ requestId: "3", type: "ping", url: "https://old.test/beacon-account", documentUrl: "https://old.test/account" }));
  b.ev.before.emit(ev({ requestId: "4", type: "xmlhttprequest", url: "https://ads.test/inframe", documentUrl: "https://ads.test/f", frameAncestors: [{ url: "https://a.test/", frameId: 0 }] }));
  const r = b.call("read_network_requests", { tabId: t.id });
  await b.answer(true);
  const text = String((await r).result);
  expect(text).toContain("https://api.test/ok");
  expect(text).toContain("https://ads.test/inframe");
  expect(text).not.toContain("old.test");
});

test("no answer refuses the read", async () => {
  const real = globalThis.setTimeout;
  const b = await start();
  const t = b.addTab("https://bank.test/account", { active: true });
  globalThis.setTimeout = ((fn: () => void, ms?: number) => real(fn, ms === 60_000 ? 5 : ms)) as typeof setTimeout;
  try {
    const r = await b.call("read_page", { tabId: t.id });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("didn't answer in time") });
    expect(r.error).not.toMatch(PRIVATE);
  } finally { globalThis.setTimeout = real; }
  await settle();
  expect(b.sent.some((s) => s.msg.cmd === "read_page")).toBe(false);
});
