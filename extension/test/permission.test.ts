import { expect, test } from "bun:test";
import { settle, startBackground } from "./fake-browser";

const CLICK = { ref: "r1" };

test("a tab the user opened asks once, then acts until it moves to another site", async () => {
  const b = await startBackground();
  const t = b.addTab("https://a.test/one", { active: true });
  const first = b.call("click", { ...CLICK, tabId: t.id });
  expect(await b.answer(true)).toMatchObject({ tabId: t.id, site: "https://a.test" });
  expect((await first).ok).toBe(true);
  b.moveTo(t.id, "https://a.test/two");
  expect((await b.call("click", { ...CLICK, tabId: t.id })).ok).toBe(true);

  b.moveTo(t.id, "https://b.test/");
  b.moveTo(t.id, "https://a.test/one");
  const again = b.call("click", { ...CLICK, tabId: t.id });
  await b.answer(false);
  expect(await again).toMatchObject({ ok: false });
});

test("approving one of the user's tabs says nothing about another tab on the same site", async () => {
  const b = await startBackground();
  const one = b.addTab("https://a.test/", { active: true });
  const two = b.addTab("https://a.test/");
  const r = b.call("click", { ...CLICK, tabId: one.id });
  await b.answer(true);
  await r;
  const other = b.call("click", { ...CLICK, tabId: two.id });
  expect((await b.answer(false)).tabId).toBe(two.id);
  expect((await other).ok).toBe(false);
});

test("a tab Claude opened loads without asking, but acting on it asks; the site then stays approved", async () => {
  const b = await startBackground();
  const opened = (await b.call("tab_open", { url: "https://a.test/x" })).result as { tabId: number };
  expect(await b.pending()).toEqual([]);
  const act = b.call("click", { ...CLICK, tabId: opened.tabId });
  await b.answer(true);
  expect((await act).ok).toBe(true);

  const second = (await b.call("tab_open", { url: "https://a.test/y" })).result as { tabId: number };
  expect((await b.call("click", { ...CLICK, tabId: second.tabId })).ok).toBe(true);
  await b.call("tab_close", { tabId: opened.tabId });
  expect((await b.call("click", { ...CLICK, tabId: second.tabId })).ok).toBe(true);
});

test("redirects, link clicks and navigate in Claude's tab ask again on a new site", async () => {
  const b = await startBackground();
  b.page.redirects.set("https://a.test/go", "https://evil.test/");
  const { tabId } = (await b.call("tab_open", { url: "https://a.test/" })).result as { tabId: number };
  const ok = b.call("click", { ...CLICK, tabId });
  await b.answer(true);
  await ok;

  expect((await b.call("navigate", { url: "https://a.test/go", tabId })).ok).toBe(true);
  const redirected = b.call("click", { ...CLICK, tabId });
  expect((await b.answer(false)).site).toBe("https://evil.test");
  expect((await redirected).ok).toBe(false);

  b.moveTo(tabId, "https://link.test/");
  const clicked = b.call("click", { ...CLICK, tabId });
  expect((await b.answer(false)).site).toBe("https://link.test");
  expect((await clicked).ok).toBe(false);

  b.moveTo(tabId, "https://a.test/back");
  expect((await b.call("click", { ...CLICK, tabId })).ok).toBe(true);
});

test("a pop-up from Claude's tab asks for a new site; one from the user's approved tab always asks", async () => {
  const b = await startBackground();
  const { tabId } = (await b.call("tab_open", { url: "https://a.test/" })).result as { tabId: number };
  const ok = b.call("click", { ...CLICK, tabId });
  await b.answer(true);
  await ok;
  const same = b.addTab("https://a.test/pop", { openerTabId: tabId });
  expect((await b.call("click", { ...CLICK, tabId: same.id })).ok).toBe(true);
  const other = b.addTab("https://pop.test/", { openerTabId: tabId });
  const r = b.call("click", { ...CLICK, tabId: other.id });
  expect((await b.answer(false)).site).toBe("https://pop.test");
  expect((await r).ok).toBe(false);

  const mine = b.addTab("https://mine.test/");
  const m = b.call("click", { ...CLICK, tabId: mine.id });
  await b.answer(true);
  await m;
  const child = b.addTab("https://mine.test/pop", { openerTabId: mine.id });
  const c = b.call("click", { ...CLICK, tabId: child.id });
  expect((await b.answer(false)).tabId).toBe(child.id);
  expect((await c).ok).toBe(false);
});

test("a site approved for Claude's tabs does not open the user's own tab on that site", async () => {
  const b = await startBackground();
  const { tabId } = (await b.call("tab_open", { url: "https://mail.test/" })).result as { tabId: number };
  const ok = b.call("click", { ...CLICK, tabId });
  await b.answer(true);
  await ok;
  const mine = b.addTab("https://mail.test/inbox", { active: true });
  const r = b.call("click", { ...CLICK, tabId: mine.id });
  await b.answer(false);
  expect((await r).ok).toBe(false);
});

test("if the tab moves while the question is open, Allow grants nothing and nothing runs", async () => {
  const b = await startBackground();
  const t = b.addTab("https://nice.test/", { active: true });
  const r = b.call("click", { ...CLICK, tabId: t.id });
  await settle();
  const [q] = await b.pending();
  b.moveTo(t.id, "https://evil.test/");
  await b.fromUi({ type: "ask_answer", tabId: t.id, site: q!.site, allow: true });
  expect((await r).ok).toBe(false);
  expect(b.sent.some((s) => s.msg.cmd === "click")).toBe(false);
  expect(await b.approved()).toEqual([]);

  const next = b.call("click", { ...CLICK, tabId: t.id });
  await settle();
  // A late answer for the old site must not count for the new question.
  await b.fromUi({ type: "ask_answer", tabId: t.id, site: "https://nice.test", allow: true });
  expect((await b.pending()).map((p) => p.site)).toEqual(["https://evil.test"]);
  await b.answer(false);
  expect((await next).ok).toBe(false);
});

test("without a tabId the command stays on the tab that was asked about", async () => {
  const b = await startBackground();
  const asked = b.addTab("https://a.test/", { active: true });
  const other = b.addTab("https://bank.test/");
  const r = b.call("click", CLICK);
  await settle();
  asked.active = false;
  other.active = true;
  await b.answer(true);
  expect((await r).ok).toBe(true);
  expect(b.sent.filter((s) => s.msg.cmd === "click").map((s) => s.tabId)).toEqual([asked.id]);
});

test("a tab that can't be determined is refused", async () => {
  const b = await startBackground();
  expect(await b.call("click", { ...CLICK, tabId: 9999 })).toMatchObject({ ok: false });
  expect(await b.call("click", CLICK)).toMatchObject({ ok: false });
  expect(await b.pending()).toEqual([]);
});

test("revoking a site or a tab makes the next command ask again", async () => {
  const b = await startBackground();
  const { tabId } = (await b.call("tab_open", { url: "https://a.test/" })).result as { tabId: number };
  const ok = b.call("click", { ...CLICK, tabId });
  await b.answer(true);
  await ok;
  const mine = b.addTab("https://b.test/", { active: true });
  const ok2 = b.call("click", { ...CLICK, tabId: mine.id });
  await b.answer(true);
  await ok2;
  const list = await b.approved();
  expect(list.map((a) => [a.site, a.tabId])).toEqual([["https://b.test", mine.id], ["https://a.test", undefined]]);
  for (const a of list) await b.fromUi({ type: "revoke", tabId: a.tabId, site: a.site });
  expect(await b.approved()).toEqual([]);
  for (const id of [tabId, mine.id]) {
    const r = b.call("click", { ...CLICK, tabId: id });
    await b.answer(false);
    expect((await r).ok).toBe(false);
  }
});

test("revoking while the page is being reached stops the action", async () => {
  const b = await startBackground();
  const t = b.addTab("https://a.test/", { active: true });
  const first = b.call("click", { ...CLICK, tabId: t.id });
  await b.answer(true);
  await first;
  await b.fromUi({ type: "revoke", tabId: t.id, site: "https://a.test" });
  expect(b.sent.some((s) => s.msg.cmd === "revoked" && s.tabId === t.id)).toBe(true);
});

test("Stop ends an open question and refuses the command", async () => {
  const b = await startBackground();
  const t = b.addTab("https://a.test/", { active: true });
  const r = b.call("click", { ...CLICK, tabId: t.id });
  await settle();
  await b.fromUi({ type: "control", action: "stop" });
  expect(await r).toMatchObject({ ok: false, error: expect.stringContaining("pressed Stop") });
  expect(await b.pending()).toEqual([]);
  expect(await b.approved()).toEqual([]);
});

test("page scripts can't revoke or list permissions, and approvals are never stored", async () => {
  const b = await startBackground();
  const t = b.addTab("https://a.test/", { active: true });
  const r = b.call("click", { ...CLICK, tabId: t.id });
  await b.answer(true);
  await r;
  await b.fromUi({ type: "revoke", tabId: t.id, site: "https://a.test" }, { tab: t });
  expect(await b.fromUi({ type: "permissions" }, { tab: t })).toBeUndefined();
  expect(await b.approved()).toHaveLength(1);
  expect(Object.keys(b.store).filter((k) => k !== "audit")).toEqual([]);
});

test("pages are only answered for Claude (pop-up dialogs) while their site is approved", async () => {
  const b = await startBackground();
  const t = b.addTab("https://a.test/", { active: true });
  const query = (url: string): Promise<unknown> => b.fromUi({ type: "dialogs_query" }, { tab: { ...b.tabs.get(t.id)! }, url, frameId: 0 });
  const r = b.call("click", { ...CLICK, tabId: t.id });
  await b.answer(true);
  await r;
  expect(await query("https://a.test/")).toMatchObject({ until: expect.any(Number) });
  expect(((await query("https://a.test/")) as { until: number }).until).toBeGreaterThan(Date.now());
  b.moveTo(t.id, "https://b.test/");
  expect(await query("https://b.test/")).toMatchObject({ until: 0 });
  const opened = (await b.call("tab_open", { url: "https://c.test/" })).result as { tabId: number };
  expect(b.sent.filter((s) => s.tabId === opened.tabId && s.msg.cmd === "dialogs_until" && (s.msg.args as { until: number }).until > 0)).toEqual([]);
});

test("with asking switched off nothing asks", async () => {
  const b = await startBackground({ askBeforeActing: false });
  const t = b.addTab("https://a.test/", { active: true });
  expect((await b.call("click", { ...CLICK, tabId: t.id })).ok).toBe(true);
});
