import { expect, test } from "bun:test";
import { createApprovals } from "../src/lib/approval";
import { ACTING_ON_TAB, ASK_TTL_MS, DENY_COOLDOWN_MS, createPrompter, refusalFor, type Question } from "../src/lib/ask";

test("a tab's approval holds on the same site (www and paths ignored) and drops on another", () => {
  const a = createApprovals();
  a.grant(1, "https://example.com");
  expect(a.check(1, "https://www.example.com/b?x=1")).toBe(true);
  expect(a.check(1, "http://example.com/")).toBe(false);
  expect(a.check(1, "https://example.com/")).toBe(false);
  a.grant(1, "https://example.com");
  expect(a.check(1, "https://example.com:8443/")).toBe(false);
  expect(a.check(2, "https://example.com")).toBe(false);
});

test("moving to another site ends a tab's approval for good; same-site changes keep it", () => {
  const a = createApprovals();
  a.grant(1, "https://a.test");
  a.onUrl(1, "https://a.test/next");
  expect(a.check(1, "https://a.test/next")).toBe(true);
  a.onUrl(1, "https://b.test/");
  a.onUrl(1, "https://a.test/");
  expect(a.check(1, "https://a.test/")).toBe(false);
});

test("in Claude's own tabs the site is approved, for all of them, until it is revoked or cleared", () => {
  const a = createApprovals();
  a.own(1);
  a.own(2);
  expect(a.check(1, "https://a.test/")).toBe(false);
  a.grant(1, "https://a.test");
  expect(a.check(2, "https://a.test/x")).toBe(true);
  expect(a.check(2, "https://b.test/")).toBe(false);
  expect(a.check(2, "about:blank")).toBe(false);
  a.forget(1);
  expect(a.check(2, "https://a.test/x")).toBe(true);
  expect(a.check(3, "https://a.test/x")).toBe(false);
  a.revokeSite("https://a.test");
  expect(a.check(2, "https://a.test/x")).toBe(false);
  a.grant(2, "https://a.test");
  a.clear();
  expect(a.sites()).toEqual([]);
});

test("visits count moves between sites, so leaving and coming back shows", () => {
  const a = createApprovals();
  const n = a.visit(1, "https://a.test/");
  a.onUrl(1, "https://a.test/2");
  expect(a.visit(1, "https://a.test/3")).toBe(n);
  a.onUrl(1, "https://b.test/");
  a.onUrl(1, "https://a.test/");
  expect(a.visit(1, "https://a.test/")).not.toBe(n);
});

function clock() {
  let t = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  return {
    now: () => t,
    schedule: (fn: () => void, ms: number) => { const e = { at: t + ms, fn, live: true }; timers.push(e); return () => { e.live = false; }; },
    advance(ms: number) { t += ms; for (const e of timers) if (e.live && e.at <= t) { e.live = false; e.fn(); } },
  };
}

const A = "https://a.test";
const B = "https://b.test";
const q = (tabId: number, site = A, perSite = false): Question => ({ tabId, site, perSite });

test("concurrent requests for a tab share one prompt; allow answers them all", async () => {
  const c = clock();
  let changes = 0;
  const p = createPrompter({ ...c, onChange: () => { changes++; } });
  const first = p.request(q(5));
  const second = p.request(q(5));
  expect(p.pending()).toEqual([{ tabId: 5, site: A }]);
  expect(p.answer(5, A, true)).toBe(true);
  expect(await first).toBe("allow");
  expect(await second).toBe("allow");
  expect(p.pending()).toEqual([]);
  expect(p.answer(5, A, true)).toBe(false);
  expect(changes).toBe(2);
});

test("Claude's own tabs on one site share one prompt; the user's tabs don't", async () => {
  const p = createPrompter(clock());
  const one = p.request(q(1, A, true));
  const two = p.request(q(2, A, true));
  void p.request(q(3));
  expect(p.pending()).toHaveLength(2);
  expect([p.siteFor(2), p.siteFor(3), p.siteFor(4)]).toEqual([A, A, null]);
  p.answer(2, A, true);
  expect([await one, await two]).toEqual(["allow", "allow"]);
  expect(p.has(3)).toBe(true);
});

test("an answer counts only for the site that was shown", async () => {
  const p = createPrompter(clock());
  const r = p.request(q(1, B));
  expect(p.answer(1, A, true)).toBe(false);
  expect(p.has(1)).toBe(true);
  p.answer(1, B, false);
  expect(await r).toBe("deny");
});

test("when the tab moves to another site its question ends; a shared one stays for the other tab", async () => {
  const p = createPrompter(clock());
  const mine = p.request(q(1));
  p.moved(1, A);
  expect(p.has(1)).toBe(true);
  p.moved(1, B);
  expect(await mine).toBe("moved");
  const shared = p.request(q(2, A, true));
  void p.request(q(3, A, true));
  p.moved(2, B);
  expect([p.has(2), p.has(3)]).toEqual([false, true]);
  p.forget(3);
  expect(await shared).toBe("moved");
});

test("no answer in 60 s times out; an answer just before does not", async () => {
  const c = clock();
  const p = createPrompter(c);
  const slow = p.request(q(1));
  c.advance(ASK_TTL_MS - 1);
  expect(p.has(1)).toBe(true);
  c.advance(1);
  expect(await slow).toBe("timeout");
  const quick = p.request(q(2));
  c.advance(ASK_TTL_MS - 1);
  p.answer(2, A, true);
  c.advance(5);
  expect(await quick).toBe("allow");
});

test("don't allow is remembered briefly, then asks again", async () => {
  const c = clock();
  const p = createPrompter(c);
  const r = p.request(q(1));
  p.answer(1, A, false);
  expect(await r).toBe("deny");
  expect(await p.request(q(1))).toBe("deny");
  expect(p.has(1)).toBe(false);
  c.advance(DENY_COOLDOWN_MS);
  const again = p.request(q(1));
  expect(p.has(1)).toBe(true);
  p.answer(1, A, true);
  expect(await again).toBe("allow");
});

test("settleAll resolves every pending prompt (Stop)", async () => {
  const p = createPrompter(clock());
  const a = p.request(q(1));
  const b = p.request(q(2));
  p.settleAll("cancel");
  expect([await a, await b]).toEqual(["cancel", "cancel"]);
});

test("refusal texts name the site only, and the acting command list", () => {
  expect(refusalFor("deny", A)).toBe("The user didn't allow Claude to use this tab (https://a.test). Ask them how to continue.");
  expect(refusalFor("timeout", undefined)).toContain("didn't answer in time");
  expect(refusalFor("moved", A)).toContain("no longer on https://a.test");
  for (const c of ["click", "navigate", "tab_close", "file_upload"]) expect(ACTING_ON_TAB.has(c)).toBe(true);
  for (const c of ["tab_open", "tab_select", "tabs_list"]) expect(ACTING_ON_TAB.has(c)).toBe(false);
});
