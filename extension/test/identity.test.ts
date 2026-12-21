import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const read = (f: string): string => readFileSync(join(ROOT, f), "utf8");
const under = (dir: string): string[] => (readdirSync(join(ROOT, dir), { recursive: true }) as string[]).filter((f) => /\.(ts|html|css|json)$/.test(f)).map((f) => join(dir, f));
const FILES = [...under("connector/src"), ...under("extension/src"), ...under("extension/static"), "connector/package.json", "extension/package.json", "package.json", "bun.lock"];

test("nothing is shared with the original, so both can be installed side by side", () => {
  for (const f of FILES) expect(read(f).match(/claude[-_]for[-_]firefox|d7om\.dev|__cff/gi), f).toBeNull();
});

test("setup text never sends the user to npm, where the original lives", () => {
  for (const f of [...FILES, "README.md", "connector/README.md"]) expect(read(f).match(/\bnpx\b/g), f).toBeNull();
});

test("setup says where to get the helper, for people who only have the add-on", () => {
  const home = "https://github.com/shibeeee/latchkey#install";
  expect(read("extension/static/setup.html")).toContain(`href="${home}"`);
  expect(read("extension/src/setup.ts")).toContain(home);
});

test("the add-on and the helper agree on their names", () => {
  const config = read("connector/src/lib/config.ts");
  const manifest = JSON.parse(read("extension/static/manifest.json")) as { name: string; browser_specific_settings: { gecko: { id: string } } };
  expect(manifest.name).toBe("Latchkey");
  expect(config).toContain(`EXTENSION_ID = "${manifest.browser_specific_settings.gecko.id}"`);
  const host = /HOST_NAME = "(\w+)"/.exec(config)![1];
  expect(read("extension/src/background.ts")).toContain(`HOST_NAME = "${host}"`);
});

test("the fork can't be published by accident, says it is unofficial, and credits the original", () => {
  expect((JSON.parse(read("connector/package.json")) as { private?: boolean }).private).toBe(true);
  for (const f of ["README.md", "connector/README.md", "extension/static/setup.html", "extension/static/options.html", "extension/static/manifest.json"]) expect(read(f), f).toMatch(/unofficial/i);
  for (const f of ["README.md", "THIRD_PARTY_NOTICES", "extension/static/setup.html"]) expect(read(f), f).toContain("Claude for Firefox");
  for (const f of ["LICENSE", "connector/LICENSE", "extension/static/LICENSE"]) expect(read(f), f).toContain("Copyright (c) 2026 d7om");
});
