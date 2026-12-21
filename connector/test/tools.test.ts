import test from "node:test";
import assert from "node:assert";
import { ACTING_TOOLS, READING_TOOLS, askWaitMs, checkArgs, FORWARDED_CMDS, TOOLS, TOOL_MAP, type Tool } from "../src/lib/tools";
import { zoomResult } from "../src/lib/results";

const tool = (name: string) => TOOL_MAP.get(name)!;

const synthetic: Tool = {
  name: "synthetic", title: "t", description: "d",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", required: [], additionalProperties: false,
    properties: {
      list: { type: "array", minItems: 1, maxItems: 3, items: { type: "string" } },
      region: { type: "array", minItems: 4, maxItems: 4, items: { type: "number" } },
      steps: { type: "array", items: { type: "object", required: ["tool"], additionalProperties: false, properties: { tool: { type: "string" }, args: { type: "object" } } } },
    },
  },
};

test("array and object types are enforced", () => {
  assert.match(checkArgs(tool("open_local"), { path: "/a", params: "x" }), /'params' must be object/);
  assert.match(checkArgs(tool("open_local"), { path: "/a", params: ["x"] }), /'params' must be object/);
  assert.match(checkArgs(tool("open_local"), { path: "/a", params: null }), /'params' must be object/);
  assert.strictEqual(checkArgs(tool("open_local"), { path: "/a", params: { a: "1" } }), "");
  assert.match(checkArgs(synthetic, { list: { 0: "a" } }), /'list' must be array/);
  assert.match(checkArgs(synthetic, { list: "a" }), /'list' must be array/);
});

test("array length and item types are enforced", () => {
  assert.strictEqual(checkArgs(synthetic, { list: ["a", "b"] }), "");
  assert.match(checkArgs(synthetic, { list: [] }), /at least 1/);
  assert.match(checkArgs(synthetic, { list: ["a", "b", "c", "d"] }), /at most 3/);
  assert.match(checkArgs(synthetic, { list: ["a", 2] }), /'list\[1\]' must be string/);
  assert.match(checkArgs(synthetic, { region: [1, 2, 3] }), /at least 4/);
  assert.match(checkArgs(synthetic, { region: [1, 2, 3, "4"] }), /'region\[3\]' must be number/);
});

test("nested objects check required and unknown keys", () => {
  assert.strictEqual(checkArgs(synthetic, { steps: [{ tool: "click", args: { x: 1 } }] }), "");
  assert.match(checkArgs(synthetic, { steps: [{ args: {} }] }), /'steps\[0\]\.tool' is required/);
  assert.match(checkArgs(synthetic, { steps: [{ tool: "a", extra: 1 }] }), /unknown key 'steps\[0\]\.extra'/);
  assert.match(checkArgs(synthetic, { steps: [{ tool: "a", args: [] }] }), /'steps\[0\]\.args' must be object/);
  assert.match(checkArgs(synthetic, { steps: ["click"] }), /'steps\[0\]' must be object/);
});

test("hover and drag need a ref or coordinates for each end", () => {
  assert.match(checkArgs(tool("hover"), {}), /'ref'.*'x'.*'y'/);
  assert.match(checkArgs(tool("hover"), { x: 5 }), /'ref'/);
  assert.strictEqual(checkArgs(tool("hover"), { x: 5, y: 6 }), "");
  assert.strictEqual(checkArgs(tool("hover"), { ref: "r1" }), "");
  assert.match(checkArgs(tool("drag"), { to_ref: "r2" }), /'from_ref'/);
  assert.match(checkArgs(tool("drag"), { from_ref: "r1" }), /'to_ref'/);
  assert.match(checkArgs(tool("drag"), { from_ref: "r1", to_x: 4 }), /'to_ref'/);
  assert.strictEqual(checkArgs(tool("drag"), { from_ref: "r1", to_x: 4, to_y: 9, steps: 5 }), "");
  assert.match(checkArgs(tool("drag"), { from_ref: "r1", to_ref: "r2", steps: 1 }), /at least 2/);
  assert.match(checkArgs(tool("drag"), { from_ref: "r1", to_ref: "r2", steps: 31 }), /at most 30/);
});

test("zoom and resize_window validate ranges", () => {
  assert.match(checkArgs(tool("zoom"), { x: 0, y: 0, width: 10 }), /'height' is required/);
  assert.match(checkArgs(tool("zoom"), { x: 0, y: 0, width: 0, height: 5 }), /at least 1/);
  assert.match(checkArgs(tool("zoom"), { x: 0, y: 0, width: 5, height: 5, scale: 9 }), /at most 4/);
  assert.strictEqual(checkArgs(tool("zoom"), { x: 1, y: 2, width: 5, height: 5, scale: 2 }), "");
  assert.match(checkArgs(tool("resize_window"), { width: 100, height: 800 }), /at least 300/);
  assert.match(checkArgs(tool("resize_window"), { width: 800.5, height: 800 }), /must be integer/);
  assert.strictEqual(checkArgs(tool("resize_window"), { width: 800, height: 600 }), "");
});

test("clients cannot pass the internal host guard argument", () => {
  for (const t of TOOLS) assert.match(checkArgs(t, { ...(t.name === "hover" ? { x: 1, y: 1 } : {}), _expectHost: "a.test" }), /unknown argument '_expectHost'|is required|pass either/);
  assert.match(checkArgs(tool("click"), { x: 1, y: 1, _expectHost: "a.test" }), /unknown argument '_expectHost'/);
});

test("new tools are forwarded to the add-on", () => {
  for (const n of ["hover", "drag", "zoom", "resize_window", "containers_list"]) assert.ok(FORWARDED_CMDS.has(n), n);
});

test("tab_open takes an optional container and new_window; containers_list is read-only", () => {
  const t = tool("tab_open");
  assert.strictEqual(checkArgs(t, { url: "https://a.test" }), "");
  assert.strictEqual(checkArgs(t, { url: "https://a.test", container: "Personal", new_window: true }), "");
  assert.strictEqual(checkArgs(t, { url: "https://a.test", active: true }), "");
  assert.match(t.description, /in the background/);
  assert.match(checkArgs(t, { url: "https://a.test", container: 3 }), /'container' must be string/);
  assert.match(checkArgs(t, { url: "https://a.test", new_window: "yes" }), /'new_window' must be boolean/);
  assert.match(checkArgs(t, { container: "Personal" }), /'url' is required/);
  assert.strictEqual(checkArgs(t, { url: "https://a.test", new_window: true, window_title: "[Claude] " }), "");
  assert.match(checkArgs(t, { url: "https://a.test", window_title: 1 }), /'window_title' must be string/);
  assert.strictEqual(tool("containers_list").annotations.readOnlyHint, true);
  assert.strictEqual(checkArgs(tool("containers_list"), {}), "");
});

test("zoomResult returns an image then a description", () => {
  const r = zoomResult({ data: "AAAA", region: { x: 812, y: 64, width: 400, height: 120 }, outWidth: 1600, outHeight: 480, tabId: 7 });
  assert.deepStrictEqual(r.content, [
    { type: "image", data: "AAAA", mimeType: "image/png" },
    { type: "text", text: "zoom of 400x120 at 812,64 → 1600x480 PNG (tabId 7)" },
  ]);
});

test("read_console_messages is forwarded and its arguments are checked", () => {
  assert.ok(FORWARDED_CMDS.has("read_console_messages"));
  const t = tool("read_console_messages");
  assert.deepStrictEqual(t.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.match(t.description, /untrusted/);
  assert.strictEqual(checkArgs(t, {}), "");
  assert.strictEqual(checkArgs(t, { level: "errors", contains: "boom", limit: 500, clear: true, tabId: 3 }), "");
  assert.match(checkArgs(t, { level: "info" }), /one of: all, errors, warnings/);
  assert.match(checkArgs(t, { limit: 501 }), /at most 500/);
  assert.match(checkArgs(t, { pattern: "a.*" }), /unknown argument 'pattern'/);
});

test("reading and acting tools tell the model about the OK and leave time for it; the rest don't", () => {
  for (const name of ["read_page", "get_page_text", "find", "screenshot", "zoom", "read_console_messages", "read_network_requests"]) assert.ok(READING_TOOLS.has(name), name);
  for (const name of [...ACTING_TOOLS, ...READING_TOOLS]) {
    assert.match(tool(name).description, /needs (the user's|their) OK in Firefox/i, name);
    assert.strictEqual(askWaitMs(name), 60_000, name);
  }
  for (const name of ["tab_open", "tab_select", "tabs_list"]) {
    assert.doesNotMatch(tool(name).description, /OK in Firefox/, name);
    assert.strictEqual(askWaitMs(name), 0);
  }
  assert.doesNotMatch(TOOLS.map((t) => t.description).join(" "), /never needs? permission|without asking/);
});
