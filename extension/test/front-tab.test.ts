import { expect, test } from "bun:test";
import { settle, startBackground } from "./fake-browser";

type Background = Awaited<ReturnType<typeof startBackground>>;
const lastBar = (b: Background, tabId: number) => b.sent.filter((s) => s.tabId === tabId && s.msg.__claudeBar).at(-1)?.msg;
const answerFrom = (b: Background, tabId: number, site: string, allow: boolean): Promise<unknown> => b.fromUi({ type: "ask_answer", site, allow }, { tab: { ...b.tabs.get(tabId)! }, frameId: 0 });

test("a question about a background tab shows on the tab the user is looking at, and can be answered there", async () => {
  const b = await startBackground();
  const mine = b.addTab("https://mine.test/", { active: true });
  const { tabId } = (await b.call("tab_open", { url: "https://a.test/" })).result as { tabId: number };
  const r = b.call("read_page", { tabId });
  await settle(10);
  expect(lastBar(b, mine.id)).toMatchObject({ ask: "https://a.test", own: true, other: true });
  await answerFrom(b, mine.id, "https://a.test", true);
  expect((await r).ok).toBe(true);
  await settle(10);
  expect(lastBar(b, mine.id)).toMatchObject({ ask: null });
  expect((await b.approved()).map((a) => [a.site, a.tabId])).toEqual([["https://a.test", undefined]]);
});

test("it follows the user to another tab, and leaves the first", async () => {
  const b = await startBackground();
  const one = b.addTab("https://one.test/", { active: true });
  const two = b.addTab("https://two.test/");
  const asked = b.addTab("https://bank.test/");
  const r = b.call("read_page", { tabId: asked.id });
  await settle(10);
  expect(lastBar(b, one.id)).toMatchObject({ ask: "https://bank.test", own: false, other: true });
  one.active = false; two.active = true;
  b.ev.activated.emit({ tabId: two.id });
  await settle(10);
  expect(lastBar(b, one.id)).toMatchObject({ ask: null });
  expect(lastBar(b, two.id)).toMatchObject({ ask: "https://bank.test" });
  await answerFrom(b, one.id, "https://bank.test", true); // no longer shown there
  expect(await b.pending()).toHaveLength(1);
  await answerFrom(b, two.id, "https://bank.test", false);
  expect((await r).ok).toBe(false);
  expect(await b.approved()).toEqual([]);
});

test("an answer there counts only for the site it showed, and never for that tab itself", async () => {
  const b = await startBackground();
  const mine = b.addTab("https://mine.test/", { active: true });
  const asked = b.addTab("https://bank.test/");
  const r = b.call("read_page", { tabId: asked.id });
  await settle(10);
  await answerFrom(b, mine.id, "https://mine.test", true);
  expect(await b.pending()).toHaveLength(1);
  await answerFrom(b, mine.id, "https://bank.test", true);
  expect((await r).ok).toBe(true);
  expect(await b.approved()).toMatchObject([{ site: "https://bank.test", tabId: asked.id }]);
});

test("the log keeps sites, not full addresses", async () => {
  const b = await startBackground({ askBeforeActing: false });
  const t = b.addTab("https://mine.test/account?id=42", { active: true });
  await b.call("tab_open", { url: "a.test/private?token=1" });
  await b.call("navigate", { url: "https://b.test/secret", tabId: t.id });
  await b.call("navigate", { url: "back", tabId: t.id });
  await settle(10);
  expect(JSON.stringify(b.store.audit)).not.toMatch(/account|private|token|secret/);
  expect(JSON.stringify(b.store.audit)).toContain("https://a.test");
});
