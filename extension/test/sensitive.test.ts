import { beforeEach, expect, test } from "bun:test";
import { startBackground } from "./fake-browser";
import { coverBoxes, isSensitive, toImage, type FrameScan } from "../src/lib/sensitive";

const el = (tagName: string, attrs: Record<string, string> = {}, over: object = {}): HTMLElement =>
  ({ tagName, isContentEditable: false, getAttribute: (n: string) => attrs[n] ?? null, ...over }) as unknown as HTMLElement;

test("passwords, payment details and one-time codes are sensitive, whatever kind of field holds them", () => {
  for (const attrs of [{ type: "password" }, { autocomplete: "cc-number" }, { name: "cardNumber" }, { id: "card_number" }, { placeholder: "CVC" },
    { name: "cardnumber" }, { "aria-label": "Security code" }, { autocomplete: "one-time-code" }, { name: "exp-date" }] as Record<string, string>[]) {
    expect(isSensitive(el("INPUT", attrs)), JSON.stringify(attrs)).toBe(true);
  }
  expect(isSensitive(el("SELECT", { name: "expiry-month" }))).toBe(true);
  expect(isSensitive(el("TEXTAREA", { "aria-label": "IBAN" }))).toBe(true);
  expect(isSensitive(el("DIV", { "aria-label": "Card number" }, { isContentEditable: true }))).toBe(true);
  expect(isSensitive(el("INPUT", { type: "text" }, { labels: [{ textContent: "Card number" }] }))).toBe(true);
  for (const e of [el("INPUT", { name: "email" }), el("DIV", { "aria-label": "Card number" }), el("INPUT", { type: "checkbox", name: "pin" }), null]) expect(isSensitive(e)).toBe(false);
});

const box = (n: number) => ({ x: n, y: n, width: 10, height: 10 });
const scan = (over: Partial<FrameScan> = {}): FrameScan => ({ frame: 0, doc: "d", origin: "https://a.test", scale: 1, width: 100, height: 50, scrollX: 0, scrollY: 0, secret: false, boxes: [], frames: [], ...over });

test("frames are covered when they hold a sensitive field at any depth, or didn't report", () => {
  const top = scan({ boxes: [box(1)], secret: true, frames: [{ frame: 1, box: box(2) }, { frame: 2, box: box(3) }, { frame: 3, box: box(4) }] });
  expect(coverBoxes([top, scan({ frame: 1 }), scan({ frame: 2, frames: [{ frame: 5, box: box(9) }] }), scan({ frame: 5, secret: true })])).toEqual([box(1), box(3), box(4)]);
  expect(coverBoxes([top, scan({ frame: 1 }), scan({ frame: 2 }), scan({ frame: 3 })])).toEqual([box(1)]);
});

test("a sensitive frame that can't be placed, or a missing top page, gives no answer", () => {
  expect(coverBoxes([scan(), scan({ frame: 7, secret: true })])).toBeUndefined();
  expect(coverBoxes([scan({ frame: 7 })])).toBeUndefined();
});

test("boxes are padded and scaled into the image", () => {
  expect(toImage({ x: 10, y: 20, width: 30, height: 10 }, { x: 0, y: 0 }, 1, 1)).toEqual([8, 18, 34, 14]);
  expect(toImage({ x: 10, y: 20, width: 30, height: 10 }, { x: 10, y: 20 }, 2, 2)).toEqual([-4, -4, 68, 28]);
});

let painted: number[][] = [];
beforeEach(() => {
  painted = [];
  const g = globalThis as unknown as Record<string, unknown>;
  g.createImageBitmap = async () => ({ width: 100, height: 50 });
  g.OffscreenCanvas = class { getContext() { return { drawImage() {}, fillRect: (...a: number[]) => painted.push(a) }; } async convertToBlob() { return new Blob(["PNG"]); } };
  g.FileReader = class { result = ""; onload = () => {}; readAsDataURL() { this.result = "data:;base64,TUFTS0VE"; this.onload(); } };
});

async function start() {
  const b = await startBackground({ askBeforeActing: false });
  b.addTab("https://a.test/", { active: true });
  b.page.answer = () => ({ ok: true, result: { width: 100, height: 50, dpr: 1, scrollX: 0, scrollY: 0 } });
  return b;
}
const ZOOM = { x: 0, y: 0, width: 50, height: 25 };

test("screenshots and zooms paint over the fields and never return the raw capture", async () => {
  const b = await start();
  b.page.scan = () => [scan({ secret: true, boxes: [{ x: 10, y: 20, width: 30, height: 10 }] })];
  const shot = await b.call("screenshot");
  expect((shot.result as { data: string }).data).toBe("TUFTS0VE");
  expect(painted).toContainEqual([8, 18, 34, 14]);
  painted = [];
  const zoom = await b.call("zoom", ZOOM);
  expect((zoom.result as { data: string }).data).toBe("TUFTS0VE");
  expect(painted).toContainEqual([16, 36, 68, 28]);
});

test("a field that moves during the capture is covered in both places", async () => {
  const b = await start();
  let n = 0;
  b.page.scan = () => [scan({ secret: true, boxes: [{ x: n++ ? 60 : 10, y: 0, width: 5, height: 5 }] })];
  expect((await b.call("screenshot")).ok).toBe(true);
  expect(painted.map((p) => p[0])).toEqual([8, 58]);
});

test("no image comes back when the fields can't be measured, the page keeps scrolling, or it was replaced", async () => {
  let n = 0;
  const cases: (() => unknown[])[] = [
    () => { throw new Error("no access"); },
    () => [],
    () => [scan(), scan({ frame: 7, secret: true })],
    () => [scan({ secret: true, boxes: [box(1)], scrollY: n++ })],
    () => [scan({ doc: String(n++) })],
    () => [scan({ secret: true, boxes: [box(1)], scale: 2 })],
  ];
  for (const [i, answer] of cases.entries()) {
    const b = await start();
    b.page.scan = answer;
    for (const [cmd, args] of [["screenshot", {}], ["zoom", ZOOM]] as const) {
      const r = await b.call(cmd, args);
      expect(r.ok, `${i} ${cmd}`).toBe(false);
      expect(JSON.stringify(r)).not.toContain("UE5H");
    }
  }
});

test("a page without sensitive fields may scroll during the capture", async () => {
  const b = await start();
  let n = 0;
  b.page.scan = () => [scan({ scrollY: n++ })];
  expect((await b.call("screenshot")).ok).toBe(true);
});
