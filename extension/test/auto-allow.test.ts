import { expect, test } from "bun:test";
import { startBackground } from "./fake-browser";

const ON = { autoAllowOpened: true };
type Opened = { tabId: number; approved: boolean; site?: string };
type Background = Awaited<ReturnType<typeof startBackground>>;
const open = async (b: Background, url: string): Promise<Opened> => (await b.call("tab_open", { url })).result as Opened;

async function asksFor(b: Background, tabId: number): Promise<string> {
  const r = b.call("read_page", { tabId });
  const { site } = await b.answer(false);
  expect((await r).ok).toBe(false);
  return site;
}

test("off by default: a site Claude opens still asks", async () => {
  const b = await startBackground();
  const t = await open(b, "https://a.test/");
  expect(t.approved).toBe(false);
  expect(await asksFor(b, t.tabId)).toBe("https://a.test");
});

test("when on, a site Claude opens or loads itself needs no question, and is listed so it can be revoked", async () => {
  const b = await startBackground(ON);
  const t = await open(b, "https://a.test/x");
  expect(t.approved).toBe(true);
  expect((await b.call("read_page", { tabId: t.tabId })).ok).toBe(true);
  expect((await b.call("navigate", { url: "https://b.test/", tabId: t.tabId })).result).toMatchObject({ approved: true });
  expect((await b.call("click", { ref: "r1", tabId: t.tabId })).ok).toBe(true);
  expect((await b.approved()).map((a) => a.site)).toEqual(["https://a.test", "https://b.test"]);
});

test("redirects, links and pop-ups to another site still ask", async () => {
  const b = await startBackground(ON);
  b.page.redirects.set("https://a.test/go", "https://evil.test/");
  const t = await open(b, "https://a.test/go");
  expect(t).toMatchObject({ approved: false, site: "https://evil.test" });
  expect(await asksFor(b, t.tabId)).toBe("https://evil.test");
  b.moveTo(t.tabId, "https://link.test/");
  expect(await asksFor(b, t.tabId)).toBe("https://link.test");
  expect(await asksFor(b, b.addTab("https://pop.test/", { openerTabId: t.tabId }).id)).toBe("https://pop.test");
});

test("the user's own tabs still ask, also on a site Claude opened, and to load another page", async () => {
  const b = await startBackground(ON);
  const mine = b.addTab("https://a.test/", { active: true });
  await open(b, "https://a.test/");
  expect(await asksFor(b, mine.id)).toBe("https://a.test");
  const other = b.addTab("https://c.test/");
  const nav = b.call("navigate", { url: "https://d.test/", tabId: other.id });
  await b.answer(false);
  expect((await nav).ok).toBe(false);
  expect(b.tabs.get(other.id)!.url).toBe("https://c.test/");
});

test("a site the user revoked or refused is not allowed again by opening it; their Allow is", async () => {
  const b = await startBackground(ON);
  const t = await open(b, "https://a.test/");
  await b.fromUi({ type: "revoke", site: "https://a.test" });
  expect((await open(b, "https://a.test/")).approved).toBe(false);
  const r = b.call("read_page", { tabId: t.tabId });
  await b.answer(true);
  expect((await r).ok).toBe(true);

  b.moveTo(t.tabId, "https://no.test/");
  await asksFor(b, t.tabId);
  expect((await open(b, "https://no.test/")).approved).toBe(false);
});

test("switching it off ends what it allowed, and keeps what the user allowed", async () => {
  const b = await startBackground(ON);
  const t = await open(b, "https://a.test/");
  b.moveTo(t.tabId, "https://mine.test/");
  const r = b.call("read_page", { tabId: t.tabId });
  await b.answer(true);
  await r;
  await (globalThis as unknown as { browser: { storage: { local: { set(o: object): Promise<void> } } } }).browser.storage.local.set({ autoAllowOpened: false });
  expect((await b.approved()).map((a) => a.site)).toEqual(["https://mine.test"]);
  expect((await open(b, "https://a.test/")).approved).toBe(false);
});

test("Stop still refuses everything", async () => {
  const b = await startBackground(ON);
  const t = await open(b, "https://a.test/");
  await b.fromUi({ type: "control", action: "stop" });
  expect((await b.call("read_page", { tabId: t.tabId })).ok).toBe(false);
  expect((await b.call("tab_open", { url: "https://b.test/" })).ok).toBe(false);
});
