import test from "node:test";
import assert from "node:assert";
import { callTool, forgetOrigins } from "../src/lib/call";
import { runBatch, isHttpsUpgrade } from "../src/lib/batch";
import { FORWARDED_CMDS, TOOL_MAP } from "../src/lib/tools";
import type { Forwarder } from "../src/lib/link";
import type { ToolResult } from "../src/lib/results";

type Call = { cmd: string; args: Record<string, unknown> };

function fakeLink(answer: (cmd: string, args: Record<string, unknown>) => unknown = () => "ok") {
  const calls: Call[] = [];
  const link: Forwarder = {
    async forward(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === "tab_host") return { tabId: 1, origin: "https://a.test" };
      return answer(cmd, args);
    },
  };
  return { link, calls };
}

const batch = (link: Forwarder, actions: unknown[]) => callTool(link, "batch", { actions });
const texts = (r: ToolResult) => r.content.flatMap((c) => (c.type === "text" ? [c.text] : []));
const shot = { data: "IMG", width: 100, height: 50, tabId: 1 };

test("batch is a tool but not a forwarded command; tab_host is forwarded but not a tool", () => {
  assert.ok(TOOL_MAP.has("batch"));
  assert.ok(!FORWARDED_CMDS.has("batch"));
  assert.ok(FORWARDED_CMDS.has("tab_host"));
  assert.ok(!TOOL_MAP.has("tab_host"));
});

test("all steps are validated before any runs", async () => {
  const { link, calls } = fakeLink();
  const r = await batch(link, [{ tool: "click", args: { x: 1, y: 1 } }, { tool: "click", args: {} }]);
  assert.strictEqual(r.isError, true);
  assert.match(texts(r)[0]!, /nothing was run.*step 2 \(click\)/);
  assert.strictEqual(calls.length, 0);
});

test("unknown, nested and connection_status steps are refused", async () => {
  for (const [tool, re] of [["nope", /unknown tool/], ["batch", /can't be used inside/], ["connection_status", /can't be used inside/]] as const) {
    const { link, calls } = fakeLink();
    const r = await batch(link, [{ tool: "tabs_list" }, { tool, args: tool === "batch" ? { actions: [{ tool: "tabs_list" }] } : {} }]);
    assert.strictEqual(r.isError, true);
    assert.match(texts(r)[0]!, re);
    assert.strictEqual(calls.length, 0);
  }
});

test("step arguments and the batch shape are checked", async () => {
  const { link } = fakeLink();
  assert.match(texts(await callTool(link, "batch", { actions: [] }))[0]!, /at least 1/);
  assert.match(texts(await callTool(link, "batch", { actions: Array(21).fill({ tool: "tabs_list" }) }))[0]!, /at most 20/);
  assert.match(texts(await callTool(link, "batch", { actions: [{ tool: "tabs_list", extra: 1 }] }))[0]!, /unknown key/);
  assert.match(texts(await batch(link, [{ tool: "tabs_list", args: { _expectHost: "x" } }]))[0]!, /unknown argument '_expectHost'/);
});

test("limits: images, total wait", async () => {
  const { link, calls } = fakeLink();
  const five = Array(5).fill({ tool: "screenshot" });
  assert.match(texts(await batch(link, five))[0]!, /at most 4 screenshot or zoom/);
  const mixed = [{ tool: "screenshot" }, { tool: "screenshot" }, { tool: "zoom", args: { x: 0, y: 0, width: 5, height: 5 } }, { tool: "zoom", args: { x: 0, y: 0, width: 5, height: 5 } }, { tool: "screenshot" }];
  assert.match(texts(await batch(link, mixed))[0]!, /step 5/);
  const waits = Array(7).fill({ tool: "wait", args: { seconds: 10 } });
  assert.match(texts(await batch(link, waits))[0]!, /more than 60 s/);
  assert.strictEqual(calls.length, 0);
});

test("stops at the first error and reports skipped steps", async () => {
  const { link, calls } = fakeLink((cmd) => { if (cmd === "type") throw new Error("no such element"); return "ok"; });
  const r = await batch(link, [{ tool: "tabs_list" }, { tool: "type", args: { text: "x" } }, { tool: "tabs_list" }, { tool: "tabs_list" }]);
  assert.strictEqual(r.isError, true);
  const t = texts(r);
  assert.deepStrictEqual(t, ["[1/4 tabs_list] ok", "[2/4 type] Error: no such element", "batch stopped at step 2 of 4; 2 later steps were not run."]);
  assert.deepStrictEqual(calls.map((c) => c.cmd), ["tab_host", "tabs_list", "type"]);
});

test("success lists each step; images follow their label in order", async () => {
  const { link } = fakeLink((cmd) => (cmd === "screenshot" ? shot : "ok"));
  const r = await batch(link, [{ tool: "screenshot" }, { tool: "tabs_list" }, { tool: "screenshot" }]);
  assert.ok(!r.isError);
  assert.deepStrictEqual(r.content.map((c) => (c.type === "image" ? "IMAGE" : c.text)), [
    "[1/3 screenshot] viewport 100x50 CSS px (tabId 1)", "IMAGE",
    "[2/3 tabs_list] ok",
    "[3/3 screenshot] viewport 100x50 CSS px (tabId 1)", "IMAGE",
    "batch done: 3 steps",
  ]);
});

test("steps share the starting tab and input steps carry its host", async () => {
  const { link, calls } = fakeLink();
  await batch(link, [{ tool: "click", args: { x: 1, y: 2 } }, { tool: "tabs_list" }, { tool: "read_page" }]);
  assert.deepStrictEqual(calls[1], { cmd: "click", args: { x: 1, y: 2, tabId: 1, _expectHost: "https://a.test" } });
  assert.deepStrictEqual(calls[2], { cmd: "tabs_list", args: {} });
  assert.deepStrictEqual(calls[3], { cmd: "read_page", args: { tabId: 1 } });
});

test("tab_open, tab_select and navigate move the pin and the expected host", async () => {
  const { link, calls } = fakeLink((cmd, args) => {
    if (cmd === "tab_open") return { tabId: 9, url: "https://b.test/x" };
    if (cmd === "tab_select") return { tabId: args.tabId, url: "https://c.test/" };
    if (cmd === "navigate") return { tabId: args.tabId, url: "https://d.test/" };
    return "ok";
  });
  await batch(link, [
    { tool: "tab_open", args: { url: "b.test/x" } },
    { tool: "click", args: { x: 1, y: 1 } },
    { tool: "tab_select", args: { tabId: 4 } },
    { tool: "key", args: { keys: "Enter" } },
    { tool: "navigate", args: { url: "d.test" } },
    { tool: "scroll", args: { direction: "down" } },
  ]);
  const by = (i: number) => calls[i]!;
  assert.strictEqual(by(1).args.url, "https://b.test/x");
  assert.deepStrictEqual([by(2).args.tabId, by(2).args._expectHost], [9, "https://b.test"]);
  assert.deepStrictEqual([by(4).args.tabId, by(4).args._expectHost], [4, "https://c.test"]);
  assert.deepStrictEqual([by(5).args.tabId, by(5).args.url], [4, "https://d.test/"]);
  assert.deepStrictEqual([by(6).args.tabId, by(6).args._expectHost], [4, "https://d.test"]);
});

test("an explicit other tabId re-pins to that tab's host", async () => {
  const { link, calls } = fakeLink();
  const orig = link.forward.bind(link);
  link.forward = async (cmd, args) => (cmd === "tab_host" && args.tabId === 5 ? (calls.push({ cmd, args }), { tabId: 5, origin: "https://e.test" }) : orig(cmd, args));
  await batch(link, [{ tool: "click", args: { x: 1, y: 1 } }, { tool: "click", args: { x: 1, y: 1, tabId: 5 } }]);
  assert.deepStrictEqual(calls.at(-1), { cmd: "click", args: { x: 1, y: 1, tabId: 5, _expectHost: "https://e.test" } });
});

test("a step starting after the 180 s deadline fails", async () => {
  const { link } = fakeLink();
  let clock = 0;
  const run = async () => { clock += 95_000; return { result: { content: [{ type: "text" as const, text: "ok" }] } }; };
  const r = await runBatch(link, [{ tool: "tabs_list" }, { tool: "tabs_list" }, { tool: "tabs_list" }, { tool: "tabs_list" }], run, () => clock);
  assert.strictEqual(r.isError, true);
  assert.deepStrictEqual(texts(r).slice(-2), ["[3/4 tabs_list] Error: batch stopped: 180 s limit", "batch stopped at step 3 of 4; 1 later step was not run."]);
});

test("a tab_host failure runs nothing", async () => {
  const link: Forwarder = { forward: async () => { throw new Error("Firefox is not connected"); } };
  const r = await batch(link, [{ tool: "tabs_list" }]);
  assert.strictEqual(r.isError, true);
  assert.match(texts(r)[0]!, /Nothing was run.*not connected/);
});

test("dialogs answered during a step are shown with that step", async () => {
  const { link } = fakeLink((cmd) => (cmd === "click" ? { done: true, dialogs: ['Dialog: confirm("Sure?") → OK'] } : "ok"));
  const r = await batch(link, [{ tool: "click", args: { x: 1, y: 1 } }, { tool: "read_console_messages" }]);
  assert.match(texts(r)[0]!, /^\[1\/2 click\] .*"done": true.* Dialog: confirm\("Sure\?"\) → OK$/s);
  assert.strictEqual(texts(r)[1], "[2/2 read_console_messages] ok");
});

test("a redirect to another site stops the batch before any later step acts", async () => {
  const { link, calls } = fakeLink((cmd) => (cmd === "navigate" ? { tabId: 1, url: "https://evil.test/login" } : "ok"));
  const r = await batch(link, [{ tool: "navigate", args: { url: "b.test" } }, { tool: "click", args: { x: 1, y: 1 } }]);
  assert.strictEqual(r.isError, true);
  assert.match(texts(r).join("\n"), /ended up on https:\/\/evil\.test instead of https:\/\/b\.test.*batch stopped at step 1 of 2/s);
  assert.deepStrictEqual(calls.map((c) => c.cmd), ["tab_host", "navigate"]);
});

test("a www redirect on the same site keeps going; a different scheme or port does not", async () => {
  for (const [landed, ok] of [["https://www.b.test/x", true], ["http://b.test/", false], ["https://b.test:8443/", false]] as const) {
    const { link } = fakeLink((cmd) => (cmd === "tab_open" ? { tabId: 2, url: landed } : "ok"));
    const r = await batch(link, [{ tool: "tab_open", args: { url: "b.test" } }, { tool: "tabs_list" }]);
    assert.strictEqual(!r.isError, ok, landed);
  }
});

test("back and forward stop when the site changes", async () => {
  const { link } = fakeLink((cmd) => (cmd === "navigate" ? { tabId: 1, url: "https://other.test/" } : "ok"));
  const r = await batch(link, [{ tool: "navigate", args: { url: "back" } }, { tool: "tabs_list" }]);
  assert.strictEqual(r.isError, true);
  assert.match(texts(r).join("\n"), /other\.test instead of https:\/\/a\.test/);
  const same = fakeLink((cmd) => (cmd === "navigate" ? { tabId: 1, url: "https://a.test/earlier" } : "ok"));
  assert.ok(!(await batch(same.link, [{ tool: "navigate", args: { url: "back" } }, { tool: "tabs_list" }])).isError);
});

test("an unknown pin sends no expected host, so the add-on re-reads the tab", async () => {
  forgetOrigins();
  const { link, calls } = fakeLink();
  const orig = link.forward.bind(link);
  link.forward = async (cmd, args) => (cmd === "tab_host" ? { tabId: 1, origin: null } : orig(cmd, args));
  await batch(link, [{ tool: "click", args: { x: 1, y: 1 } }]);
  assert.deepStrictEqual(calls.at(-1), { cmd: "click", args: { x: 1, y: 1, tabId: 1 } });
});

test("a batch cuts its text output at 2 MB and stops", async () => {
  const { link } = fakeLink((cmd) => (cmd === "get_page_text" ? "x".repeat(1_500_000) : "ok"));
  const r = await batch(link, [{ tool: "get_page_text" }, { tool: "get_page_text" }, { tool: "tabs_list" }]);
  assert.strictEqual(r.isError, true);
  const size = texts(r).reduce((n, t) => n + t.length, 0);
  assert.ok(size < 2 * 1024 * 1024 + 2000, String(size));
  assert.match(texts(r).join("\n"), /output cut.*batch stopped at step 2 of 3/s);
});

test("a single input call is pinned to the origin last returned for its tab", async () => {
  forgetOrigins();
  const { link, calls } = fakeLink((cmd) => (cmd === "screenshot" ? { ...shot, tabId: 7, url: "https://www.shop.test/cart" } : "ok"));
  await callTool(link, "screenshot");
  await callTool(link, "click", { x: 1, y: 1 });
  await callTool(link, "click", { x: 1, y: 1, tabId: 8 });
  assert.deepStrictEqual(calls[1], { cmd: "click", args: { x: 1, y: 1, tabId: 7, _expectHost: "https://shop.test" } });
  assert.deepStrictEqual(calls[2], { cmd: "click", args: { x: 1, y: 1, tabId: 8 } });
  forgetOrigins();
});

test("with no origin known, a single input call goes out unchanged", async () => {
  forgetOrigins();
  const { link, calls } = fakeLink();
  await callTool(link, "click", { x: 1, y: 1 });
  assert.deepStrictEqual(calls[0], { cmd: "click", args: { x: 1, y: 1 } });
});

test("tabs_list results pin explicit tabIds", async () => {
  forgetOrigins();
  const { link, calls } = fakeLink((cmd) => (cmd === "tabs_list" ? [{ tabId: 3, url: "http://localhost:3000/a" }] : "ok"));
  await callTool(link, "tabs_list");
  await callTool(link, "key", { keys: "Enter", tabId: 3 });
  assert.strictEqual(calls[1]!.args._expectHost, "http://localhost:3000");
  forgetOrigins();
});

test("a tab that only reports its site still pins single calls and batches", async () => {
  forgetOrigins();
  const { link, calls } = fakeLink((cmd) => (cmd === "tab_open" ? { tabId: 6, site: "https://a.test", approved: false } : "ok"));
  await callTool(link, "tab_open", { url: "https://a.test/x" });
  await callTool(link, "click", { x: 1, y: 1 });
  assert.deepStrictEqual(calls[1]!.args, { x: 1, y: 1, tabId: 6, _expectHost: "https://a.test" });
  const r = await batch(link, [{ tool: "tab_open", args: { url: "https://a.test/x" } }, { tool: "click", args: { x: 1, y: 1 } }]);
  assert.ok(!r.isError, texts(r).join());
  const moved = await batch(fakeLink(() => ({ tabId: 6, site: "https://evil.test" })).link, [{ tool: "tab_open", args: { url: "https://a.test/x" } }, { tool: "click", args: { x: 1, y: 1 } }]);
  assert.strictEqual(moved.isError, true);
  forgetOrigins();
});

test("http to https on the same site is an upgrade, other changes are not", () => {
  assert.equal(isHttpsUpgrade("http://github.com", "https://github.com"), true);
  assert.equal(isHttpsUpgrade("https://github.com", "http://github.com"), false);
  assert.equal(isHttpsUpgrade("http://github.com", "https://evil.com"), false);
  assert.equal(isHttpsUpgrade("http://github.com:8080", "https://github.com"), false);
  assert.equal(isHttpsUpgrade(undefined, "https://github.com"), false);
});

test("a Stop error mid-batch ends the batch at that step with the user's message", async () => {
  const STOPPED = "The user pressed Stop in Firefox. Ask them how to continue; they can press Resume on the page or in the toolbar popup.";
  let n = 0;
  const { link, calls } = fakeLink((cmd) => {
    if (cmd === "key" && ++n === 2) throw new Error(STOPPED);
    return "ok";
  });
  const r = await batch(link, [{ tool: "key", args: { keys: "a" } }, { tool: "key", args: { keys: "b" } }, { tool: "key", args: { keys: "c" } }]);
  assert.strictEqual(r.isError, true);
  const t = texts(r);
  assert.ok(t.some((x) => x.includes(STOPPED)));
  assert.match(t.at(-1)!, /batch stopped at step 2 of 3; 1 later step was not run/);
  assert.strictEqual(calls.filter((c) => c.cmd === "key").length, 2);
});

test("a single call refused for Stop surfaces the message as a tool error", async () => {
  const STOPPED = "The user pressed Stop in Firefox. Ask them how to continue; they can press Resume on the page or in the toolbar popup.";
  const { link } = fakeLink(() => { throw new Error(STOPPED); });
  const r = await callTool(link, "scroll", { direction: "down" });
  assert.strictEqual(r.isError, true);
  assert.strictEqual(texts(r)[0], `Error: ${STOPPED}`);
});

test("a per-tab permission denial ends the batch at that step with the user's message", async () => {
  const DENIED = "The user didn't allow Claude to use this tab (Bank). Ask them, or open a new tab with tab_open.";
  const { link, calls } = fakeLink((cmd) => { if (cmd === "click") throw new Error(DENIED); return "ok"; });
  const r = await batch(link, [{ tool: "key", args: { keys: "a" } }, { tool: "click", args: { x: 1, y: 1 } }, { tool: "key", args: { keys: "c" } }]);
  assert.strictEqual(r.isError, true);
  const t = texts(r);
  assert.ok(t.some((x) => x.includes(`[2/3 click] Error: ${DENIED}`)));
  assert.strictEqual(t.at(-1), "batch stopped at step 2 of 3; 1 later step was not run.");
  assert.deepStrictEqual(calls.map((c) => c.cmd), ["tab_host", "key", "click"]);
});

test("a batch survives one full permission wait, but not an endless row of them", async () => {
  const { link } = fakeLink();
  let clock = 0;
  const run = async (_l: Forwarder, name: string) => { clock += name === "click" ? 61_000 : 59_000; return { result: { content: [{ type: "text" as const, text: "ok" }] } }; };
  const click = { tool: "click", args: { x: 1, y: 1 } };
  assert.ok(!(await runBatch(link, [click, { tool: "tabs_list" }, { tool: "tabs_list" }], run, () => clock)).isError);
  clock = 0;
  const r = await runBatch(link, [click, click, click, { tool: "tabs_list" }], run, () => clock);
  assert.strictEqual(r.isError, true);
  assert.match(texts(r).join("\n"), /\[4\/4 tabs_list\] Error: batch stopped: 180 s limit/);
});
