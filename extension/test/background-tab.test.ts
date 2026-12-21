import { expect, test } from "bun:test";
import { startBackground } from "./fake-browser";

test("Claude's new tab opens behind the user's, and says to pass its tabId", async () => {
  const b = await startBackground();
  const mine = b.addTab("https://mine.test/", { active: true });
  const r = (await b.call("tab_open", { url: "https://a.test/" })).result as { tabId: number; note?: string };
  expect(b.tabs.get(mine.id)!.active).toBe(true);
  expect(b.tabs.get(r.tabId)!.active).toBe(false);
  expect(r.note).toContain("tabId");
  expect(b.focused).toEqual([]);
});

test("it comes to the front only when asked to", async () => {
  const b = await startBackground();
  b.addTab("https://mine.test/", { active: true });
  const r = (await b.call("tab_open", { url: "https://a.test/", active: true })).result as { tabId: number; note?: string };
  expect(b.tabs.get(r.tabId)!.active).toBe(true);
  expect(r.note).toBeUndefined();
  expect(b.focused).toEqual([1]);
});

test("a tab opened from Claude's background tab doesn't take the user away; from the tab they are on it may", async () => {
  for (const switchFirst of [true, false]) {
    const b = await startBackground();
    const mine = b.addTab("https://mine.test/", { active: true });
    const { tabId } = (await b.call("tab_open", { url: "https://a.test/" })).result as { tabId: number };
    const popUp = (from: number) => {
      if (switchFirst) b.ev.activated.emit({ tabId: b.nextTabId(), previousTabId: from });
      const t = b.addTab("https://a.test/pop", { openerTabId: tabId, active: true });
      if (!switchFirst) b.ev.activated.emit({ tabId: t.id, previousTabId: from });
      return t.id;
    };
    popUp(mine.id);
    expect(b.tabs.get(mine.id)!.active).toBe(true);
    const watched = popUp(tabId);
    expect(b.tabs.get(watched)!.active).toBe(true);
  }
});

test("asking for a new window gives a background tab, unless the user allows windows", async () => {
  const b = await startBackground();
  const mine = b.addTab("https://mine.test/", { active: true });
  const r = (await b.call("tab_open", { url: "https://a.test/", new_window: true, window_title: "[Claude] " })).result as { tabId: number; windowId: number; newWindow?: boolean; note?: string };
  expect(r).toMatchObject({ windowId: mine.windowId, note: expect.stringContaining("new windows are switched off") });
  expect(r.newWindow).toBeUndefined();
  expect(b.tabs.get(mine.id)!.active).toBe(true);

  const w = await startBackground({ allowWindows: true });
  w.addTab("https://mine.test/", { active: true });
  expect((await w.call("tab_open", { url: "https://a.test/", new_window: true })).result).toMatchObject({ windowId: 2, newWindow: true });
});

test("reading, acting and capturing in a background tab leave the user's tab in front", async () => {
  const b = await startBackground({ askBeforeActing: false });
  const mine = b.addTab("https://mine.test/", { active: true });
  const { tabId } = (await b.call("tab_open", { url: "https://a.test/" })).result as { tabId: number };
  await b.call("click", { ref: "r1", tabId });
  await b.call("read_page", { tabId });
  await b.call("screenshot", { tabId });
  expect(b.captures).toEqual([tabId]);
  expect(b.tabs.get(mine.id)!.active).toBe(true);
});
