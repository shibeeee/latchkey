import test, { type TestContext } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const INDEX = path.join(__dirname, "..", "..", "dist", "index.js");

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cff-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, CLAUDE_FOR_FIREFOX_HOME: path.join(root, "app"), CLAUDE_FOR_FIREFOX_MOZ_DIR: path.join(root, "moz") };
  const run = (...args: string[]) => spawnSync(process.execPath, [INDEX, ...args], { env, encoding: "utf8" });
  return { root, env, run, home: env.CLAUDE_FOR_FIREFOX_HOME, manifest: path.join(root, "moz", "claude_for_firefox.json") };
}

test("install writes the app copy, launcher and manifest", (t) => {
  const s = sandbox(t);
  const r = s.run("install", "--no-claude");
  assert.strictEqual(r.status, 0, r.stderr);

  const launcher = path.join(s.home, process.platform === "win32" ? "host.bat" : "host.sh");
  const entry = path.join(s.home, "app", "dist", "index.js");
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(s.manifest, "utf8")), {
    name: "claude_for_firefox",
    description: "Claude for Firefox",
    path: launcher,
    type: "stdio",
    allowed_extensions: ["claude-for-firefox@d7om.dev"],
  });
  for (const f of ["dist/index.js", "package.json", "LICENSE", "dist/lib/host.js"]) assert.ok(fs.existsSync(path.join(s.home, "app", f)), f);
  if (process.platform !== "win32") {
    assert.ok(fs.statSync(launcher).mode & 0o100, "launcher is executable");
    assert.strictEqual(fs.statSync(s.home).mode & 0o777, 0o700);
    const text = fs.readFileSync(launcher, "utf8");
    assert.ok(text.includes(`'${process.execPath}'`) && text.includes(`'${entry}' host "$@"`), text);
  }
  assert.ok(r.stdout.includes(JSON.stringify(entry)), "prints the settings for other apps");
});

test("install twice is fine and replaces the old copy", (t) => {
  const s = sandbox(t);
  assert.strictEqual(s.run("install", "--no-claude").status, 0);
  fs.writeFileSync(path.join(s.home, "app", "stale.txt"), "x");
  const again = s.run("install", "--no-claude");
  assert.strictEqual(again.status, 0, again.stderr);
  assert.ok(!fs.existsSync(path.join(s.home, "app", "stale.txt")));
  assert.ok(fs.existsSync(s.manifest));
});

test("the installed copy works", (t) => {
  const s = sandbox(t);
  s.run("install", "--no-claude");
  const r = spawnSync(process.execPath, [path.join(s.home, "app", "dist", "index.js"), "--version"], { encoding: "utf8" });
  assert.match(r.stdout, /^\d+\.\d+\.\d+\n$/);
});

test("uninstall removes everything", (t) => {
  const s = sandbox(t);
  s.run("install", "--no-claude");
  const r = s.run("uninstall", "--no-claude");
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(s.manifest));
  assert.ok(!fs.existsSync(s.home));
});

test("install writes a private token and uninstall removes only its own files", (t) => {
  const s = sandbox(t);
  s.run("install", "--no-claude");
  const tokenPath = path.join(s.home, "bridge-token");
  const first = fs.readFileSync(tokenPath, "utf8").trim();
  assert.match(first, /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") assert.strictEqual(fs.statSync(tokenPath).mode & 0o777, 0o600);
  s.run("install", "--no-claude");
  assert.notStrictEqual(fs.readFileSync(tokenPath, "utf8").trim(), first, "rewritten on each install");

  fs.writeFileSync(path.join(s.home, "mine.txt"), "keep");
  assert.strictEqual(s.run("uninstall", "--no-claude").status, 0);
  assert.ok(!fs.existsSync(tokenPath));
  assert.ok(fs.existsSync(path.join(s.home, "mine.txt")), "unknown files survive");
});

test("install uses the default location under a fake HOME", (t) => {
  const s = sandbox(t);
  const env: NodeJS.ProcessEnv = { ...s.env };
  delete env.CLAUDE_FOR_FIREFOX_HOME;
  // LOCALAPPDATA too: without it, this test wrote into the real app folder on Windows.
  env.XDG_DATA_HOME = env.LOCALAPPDATA = path.join(s.root, "xdg");
  const r = spawnSync(process.execPath, [INDEX, "install", "--no-claude"], { env: { ...env, HOME: s.root }, encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(s.root, "xdg", "claude-for-firefox", "bridge-token")));
});

test("forks get a manifest only when their profile folder exists", { skip: process.platform !== "linux" }, (t) => {
  const s = sandbox(t);
  const home = path.join(s.root, "home");
  fs.mkdirSync(path.join(home, ".zen"), { recursive: true });
  const env: NodeJS.ProcessEnv = { ...s.env, HOME: home };
  delete env.CLAUDE_FOR_FIREFOX_MOZ_DIR;
  const run = (...a: string[]) => spawnSync(process.execPath, [INDEX, ...a], { env, encoding: "utf8" });
  const r = run("install", "--no-claude");
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /Set up for: Firefox, Zen/);
  for (const d of [".mozilla", ".zen"]) assert.ok(fs.existsSync(path.join(home, d, "native-messaging-hosts", "claude_for_firefox.json")), d);
  assert.ok(!fs.existsSync(path.join(home, ".librewolf")));

  run("uninstall", "--no-claude");
  for (const d of [".mozilla", ".zen"]) assert.ok(!fs.existsSync(path.join(home, d, "native-messaging-hosts", "claude_for_firefox.json")), d);
});

test("--help and unknown commands", (t) => {
  const s = sandbox(t);
  assert.match(s.run("--help").stdout, /install/);
  assert.strictEqual(s.run("bogus").status, 2);
});
