import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DARK, KEY_ICON, LIGHT, type Theme } from "../src/lib/theme";
import { siteName } from "../src/lib/origin";

const STATIC = join(import.meta.dir, "..", "static");
const css = readFileSync(join(STATIC, "ui.css"), "utf8");
const block = (from: number): Record<string, string> => Object.fromEntries([...css.slice(from, css.indexOf("}", from)).matchAll(/--([a-z-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1]!, m[2]!]));
const light = block(css.indexOf(":root"));
const dark = block(css.indexOf(":root", css.indexOf("prefers-color-scheme: dark")));

test("the on-page controls use the same colours and icon as the add-on's pages", () => {
  for (const k of Object.keys(LIGHT) as (keyof Theme)[]) expect([light[k], dark[k]], k).toEqual([LIGHT[k], DARK[k]]);
  for (const f of ["popup.html", "setup.html", "icons/icon.svg"]) expect(readFileSync(join(STATIC, f), "utf8"), f).toContain(KEY_ICON);
});

const lum = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string): number => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

test("text meets WCAG AA (4.5:1), controls and status marks 3:1, in both themes", () => {
  for (const t of [light, dark]) {
    for (const [fg, bg] of [["ink", "bg"], ["ink", "surface"], ["muted", "bg"], ["muted", "surface"], ["bad", "bg"], ["on-accent", "accent"]]) expect(contrast(t[fg!]!, t[bg!]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    for (const fg of ["strong", "accent", "ok", "bad"]) for (const bg of ["bg", "surface"]) expect(contrast(t[fg]!, t[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
  }
});

test("nothing is loaded from the network", () => {
  for (const f of (readdirSync(STATIC, { recursive: true }) as string[]).filter((n) => /\.(html|css|svg)$/.test(n))) {
    expect(readFileSync(join(STATIC, f), "utf8").match(/(src=|url\(|@import|<link[^>]*href=)["']?https?:/g), f).toBeNull();
  }
});

test("a site without encryption is shown with its scheme", () => {
  expect(siteName("https://a.test:8443")).toBe("a.test:8443");
  expect(siteName("http://a.test")).toBe("http://a.test");
});
