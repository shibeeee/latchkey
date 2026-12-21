import test from "node:test";
import assert from "node:assert";
import { createRing } from "../src/lib/ring";
import { describeArgs } from "../src/lib/describe";
import { clip, formatReport, selectEntries, type ConsoleEntry } from "../src/lib/console-report";

const at = (h: number, m: number, s: number, ms = 0): number => new Date(2024, 0, 1, h, m, s, ms).getTime();
const entry = (level: ConsoleEntry["level"], text: string, t = at(14, 2, 12, 104)): ConsoleEntry => ({ t, level, text });

test("ring drops the oldest entries past its cap and counts them", () => {
  const ring = createRing<number>(3);
  for (const n of [1, 2, 3, 4, 5]) ring.push(n);
  assert.deepStrictEqual(ring.items(), [3, 4, 5]);
  assert.strictEqual(ring.dropped(), 2);
  ring.clear();
  assert.deepStrictEqual([ring.items().length, ring.dropped()], [0, 0]);
});

test("clip caps length and keeps short text as is", () => {
  assert.strictEqual(clip("short"), "short");
  const long = clip("x".repeat(5000));
  assert.strictEqual(long.length, 2000);
  assert.ok(long.endsWith("…"));
});

test("describeArgs prints strings raw and values compactly", () => {
  assert.strictEqual(describeArgs(["hi", 3, null, undefined, true]), "hi 3 null undefined true");
  assert.strictEqual(describeArgs([{ a: 1, b: ["x", { c: 2 }] }]), '{"a":1,"b":["x", {"c":2}]}');
  assert.strictEqual(describeArgs([() => 1, 10n, Symbol("s")]), "[Function] 10n Symbol(s)");
});

test("describeArgs survives circular references and stops at depth 3", () => {
  const a: Record<string, unknown> = { name: "a" };
  a.self = a;
  assert.strictEqual(describeArgs([a]), '{"name":"a","self":[Circular]}');
  assert.strictEqual(describeArgs([{ l1: { l2: { l3: { l4: 1 } } } }]), '{"l1":{"l2":{"l3":[Object]}}}');
});

test("describeArgs never runs getters", () => {
  let ran = false;
  const o = { ok: 1 };
  Object.defineProperty(o, "trap", { enumerable: true, get() { ran = true; return 1; } });
  assert.strictEqual(describeArgs([o]), '{"ok":1,"trap":[getter]}');
  assert.strictEqual(ran, false);
});

test("describeArgs spends a fixed budget on huge values", () => {
  const big = Array.from({ length: 1_000_000 }, (_, i) => `item-${i}`);
  const out = describeArgs([big], 2000);
  assert.ok(out.length <= 2200, String(out.length));
  assert.match(out, /more$|…/);
});

test("describeArgs formats errors with name, message and stack frames", () => {
  const err = new TypeError("x is undefined");
  err.stack = "TypeError: x is undefined\nrender@https://a.test/main.js:10:5\nmain@https://a.test/main.js:20:1";
  assert.strictEqual(describeArgs([err]), "TypeError: x is undefined\n    render@https://a.test/main.js:10:5\n    main@https://a.test/main.js:20:1");
});

test("selectEntries filters by level, plain substring and limit", () => {
  const all = [entry("log", "hello"), entry("warn", "careful"), entry("error", "TypeError boom"), entry("exception", "Uncaught boom"), entry("debug", "d")];
  assert.deepStrictEqual(selectEntries(all, { level: "errors" }).map((e) => e.text), ["TypeError boom", "Uncaught boom"]);
  assert.deepStrictEqual(selectEntries(all, { level: "warnings" }).map((e) => e.text), ["careful", "TypeError boom", "Uncaught boom"]);
  assert.deepStrictEqual(selectEntries(all, { contains: "BOOM" }).length, 2);
  assert.deepStrictEqual(selectEntries(all, { contains: ".*" }), []);
  assert.deepStrictEqual(selectEntries(all, { limit: 2 }).map((e) => e.text), ["Uncaught boom", "d"]);
});

test("formatReport writes a header, timestamps and the late and dropped notes", () => {
  const info = { url: "https://app.example.com/x", since: at(14, 2, 11), late: false, dropped: 3 };
  assert.strictEqual(
    formatReport([entry("exception", "Uncaught boom"), entry("log", "{}", at(14, 2, 13))], info, {}),
    "Console for https://app.example.com/x (captured since 14:02:11, 3 dropped):\n[14:02:12.104] ERROR Uncaught boom\n[14:02:13.000] LOG {}",
  );
  assert.match(formatReport([], { ...info, dropped: 0, late: true }, {}), /captured since 14:02:11; Latchkey started watching this page late, reload the tab.*:\nNo matching console messages\.$/);
});
