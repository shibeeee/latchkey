import { expect, test } from "bun:test";
import { settle, startBackground } from "./fake-browser";

type Background = Awaited<ReturnType<typeof startBackground>>;
const barUntil = (b: Background, tabId: number): number => b.sent.filter((s) => s.tabId === tabId && s.msg.__claudeBar).at(-1)!.msg.until as number;

test("the bar goes away 10 seconds after Claude's last action, not minutes later", async () => {
  const b = await startBackground({ askBeforeActing: false });
  const t = b.addTab("https://a.test/", { active: true });
  await b.call("click", { ref: "r1", tabId: t.id });
  expect(barUntil(b, t.id) - Date.now()).toBeGreaterThan(8_000);
  expect(barUntil(b, t.id) - Date.now()).toBeLessThanOrEqual(10_000);
});

test("the time counts from the end of the action", async () => {
  const b = await startBackground({ askBeforeActing: false });
  const t = b.addTab("https://a.test/", { active: true });
  const normal = b.page.answer;
  b.page.answer = async (id, msg) => { if (msg.cmd === "click") await settle(80); return normal(id, msg); };
  const began = Date.now();
  await b.call("click", { ref: "r1", tabId: t.id });
  expect(barUntil(b, t.id)).toBeGreaterThanOrEqual(began + 10_000 + 70);
});

test("an action that ends on a site that isn't approved leaves no bar there", async () => {
  const b = await startBackground();
  const t = b.addTab("https://a.test/", { active: true });
  const normal = b.page.answer;
  b.page.answer = (id, msg) => { if (msg.cmd === "click") b.moveTo(id, "https://b.test/"); return normal(id, msg); };
  const r = b.call("click", { ref: "r1", tabId: t.id });
  await b.answer(true);
  await r;
  expect(barUntil(b, t.id)).toBe(0);
});
