import test from "node:test";
import assert from "node:assert";
import { ACTIVE_WINDOW_MS, decide, dialogLine, isDialogMode, toastLine } from "../src/lib/dialog";

const T0 = 1_000_000;
const state = (mode: "accept" | "dismiss" | "off", last = T0) => ({ until: last + ACTIVE_WINDOW_MS, mode });

test("the note on the page says what was asked and answered, in plain words", () => {
  assert.strictEqual(toastLine({ kind: "confirm", message: "Delete this item?", label: "Cancel" }), "The page asked “Delete this item?”. Latchkey answered Cancel.");
  assert.strictEqual(toastLine({ kind: "alert", message: " Saved ", label: "dismissed" }), "The page said “Saved”. Latchkey closed it.");
  assert.strictEqual(toastLine({ kind: "alert", message: "", label: "dismissed" }), "The page opened a pop-up. Latchkey closed it.");
  assert.ok(toastLine({ kind: "alert", message: "x".repeat(500), label: "dismissed" }).length < 140);
});

test("accept answers OK, default text and dismisses alerts", () => {
  assert.deepStrictEqual(decide(state("accept"), T0 + 1, "confirm"), { value: true, label: "OK" });
  assert.deepStrictEqual(decide(state("accept"), T0 + 1, "prompt", "Ada"), { value: "Ada", label: '"Ada"' });
  assert.deepStrictEqual(decide(state("accept"), T0 + 1, "prompt"), { value: "", label: '""' });
  assert.deepStrictEqual(decide(state("accept"), T0 + 1, "alert"), { value: undefined, label: "dismissed" });
});

test("dismiss answers Cancel", () => {
  assert.deepStrictEqual(decide(state("dismiss"), T0, "confirm"), { value: false, label: "Cancel" });
  assert.deepStrictEqual(decide(state("dismiss"), T0, "prompt", "x"), { value: null, label: "Cancel" });
});

test("'show them to me' never answers", () => {
  for (const kind of ["alert", "confirm", "prompt"] as const) assert.strictEqual(decide(state("off"), T0, kind), null);
});

test("nothing is answered outside the window after Claude's last action", () => {
  assert.notStrictEqual(decide(state("accept"), T0 + ACTIVE_WINDOW_MS - 1, "confirm"), null);
  assert.strictEqual(decide(state("accept"), T0 + ACTIVE_WINDOW_MS, "confirm"), null);
  assert.strictEqual(decide({ until: 0, mode: "accept" }, T0, "alert"), null);
});

test("dialogLine shows what Claude would see", () => {
  assert.strictEqual(dialogLine({ kind: "confirm", message: "Delete 3 items?", label: "OK" }), 'Dialog: confirm("Delete 3 items?") → OK');
  assert.strictEqual(dialogLine({ kind: "alert", message: 'say "hi"', label: "dismissed" }), 'Dialog: alert("say \\"hi\\"") → dismissed');
});

test("only the three modes are accepted from storage", () => {
  assert.ok(["accept", "dismiss", "off"].every(isDialogMode));
  assert.ok(![undefined, "", "ACCEPT", 1].some(isDialogMode));
});
