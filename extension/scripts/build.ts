import { cpSync, rmSync, watch } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "build");
const entries = ["background", "content", "overlay", "scan", "hooks", "popup", "options", "setup-page"];

// One plain, unminified script per entry: the add-on loads each file as is (and content/overlay are injected one by
// one), so nothing may be shared through chunks.
async function build(): Promise<boolean> {
  rmSync(out, { recursive: true, force: true });
  cpSync(join(root, "static"), out, { recursive: true });
  for (const name of entries) {
    const result = await Bun.build({
      entrypoints: [join(root, "src", `${name}.ts`)],
      outdir: out,
      target: "browser",
      format: "iife",
      minify: false,
      sourcemap: "none",
    });
    if (!result.success) {
      for (const log of result.logs) console.error(log);
      return false;
    }
  }
  console.log(`Built the add-on into ${out}`);
  return true;
}

const ok = await build();
if (!process.argv.includes("--watch")) process.exit(ok ? 0 : 1);

let timer: ReturnType<typeof setTimeout> | undefined;
for (const dir of ["src", "static"]) {
  watch(join(root, dir), { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(build, 100);
  });
}
console.log("Watching src/ and static/ for changes.");
