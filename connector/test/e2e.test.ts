import test, { type TestContext } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { encode, createDecoder } from "../src/lib/frame";

const INDEX = path.join(__dirname, "..", "..", "dist", "index.js");
const posix = process.platform !== "win32";

interface Msg { id?: number; cmd?: string; args?: { url?: string }; type?: string; [k: string]: unknown }
type Answer = (msg: Msg) => Record<string, unknown> | null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { result: any; error?: unknown };

function sandbox(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cff-e2e-"));
  const env = { ...process.env, LATCHKEY_HOME: home };
  fs.writeFileSync(path.join(home, "bridge-token"), "ab".repeat(32));
  if (!posix) fs.writeFileSync(path.join(home, "pipe-name"), `\\\\.\\pipe\\cff-test-${process.pid}-${Date.now()}\n`);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, env };
}

// Plays Firefox: speaks native messaging to `index.js host` and answers requests through `answer(msg)`.
function fakeFirefox(t: TestContext, env: NodeJS.ProcessEnv, answer: Answer) {
  const host = spawn(process.execPath, [INDEX, "host", "/some/manifest.json", "latchkey@personal.local"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const seen: Msg[] = [];
  host.stdout.on("data", createDecoder((msg: Msg) => {
    if (msg.id == null) return;
    seen.push(msg);
    const body = answer(msg);
    if (body) host.stdin.write(encode({ id: msg.id, ...body }));
  }));
  host.stdin.write(encode({ type: "hello", version: "1.9.0" }));
  t.after(() => host.kill());
  return { host, seen };
}

function mcpClient(t: TestContext, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [INDEX], { env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  const replies = new Map<number, (m: Reply) => void>();
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d: string) => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      replies.get(msg.id)?.(msg);
    }
  });
  let n = 0;
  return (method: string, params: unknown = {}) => new Promise<Reply>((resolve, reject) => {
    const id = ++n;
    const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 8000);
    replies.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

const waitFor = async (fn: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("timed out");
};
const socketPath = (home: string) => (posix ? path.join(home, "bridge.sock") : fs.readFileSync(path.join(home, "pipe-name"), "utf8").trim());
const textOf = (r: Reply): string => r.result.content[0].text;
const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } };

test("without a host, tools explain how to get connected", async (t) => {
  const { env } = sandbox(t);
  const rpc = mcpClient(t, env);
  const init = await rpc("initialize", INIT);
  assert.deepStrictEqual(init.result.serverInfo, { name: "latchkey", title: "Latchkey", version: "1.9.0" });
  assert.match(init.result.instructions, /when the user gives a link.*use these tools without being told to/);
  assert.strictEqual((await rpc("tools/list")).result.tools.length, 26);

  const status = JSON.parse(textOf(await rpc("tools/call", { name: "connection_status", arguments: {} })));
  assert.strictEqual(status.connected, false);
  assert.match(status.advice, /index\.js install/);
  const tabs = await rpc("tools/call", { name: "tabs_list", arguments: {} });
  assert.strictEqual(tabs.result.isError, true);

  const bad = await rpc("tools/call", { name: "tab_open", arguments: { url: "file:///etc/passwd" } });
  assert.strictEqual(bad.result.isError, true);
});

test("MCP servers reach the add-on through the host, concurrently", async (t) => {
  const { env, home } = sandbox(t);
  const { seen } = fakeFirefox(t, env, (m) => (m.cmd === "tabs_list" ? { ok: true, result: [{ tabId: 7, title: "Fake", url: "https://example.com/", active: true, windowId: 1 }] } : { ok: false, error: `no ${m.cmd}` }));
  await waitFor(() => fs.existsSync(socketPath(home)));

  const a = mcpClient(t, env);
  const b = mcpClient(t, env);
  await Promise.all([a("initialize", INIT), b("initialize", INIT)]);

  const [ra, rb] = await Promise.all([
    a("tools/call", { name: "tabs_list", arguments: {} }),
    b("tools/call", { name: "tabs_list", arguments: {} }),
  ]);
  for (const r of [ra, rb]) assert.deepStrictEqual(JSON.parse(textOf(r))[0], { tabId: 7, title: "Fake", url: "https://example.com/", active: true, windowId: 1 });
  const ids = seen.filter((m) => m.cmd === "tabs_list").map((m) => m.id);
  assert.strictEqual(new Set(ids).size, 2, "ids remapped so sessions can't collide");

  const failing = await a("tools/call", { name: "tab_close", arguments: { tabId: 1 } });
  assert.strictEqual(failing.result.isError, true);
  assert.match(textOf(failing), /no tab_close/);

  const status = JSON.parse(textOf(await a("tools/call", { name: "connection_status", arguments: {} })));
  assert.deepStrictEqual({ ...status, advice: undefined }, { bridge_version: "1.9.0", connected: true, addon_version: "1.9.0", addon_up_to_date: true, stopped: false, ask_before_acting: false, advice: undefined });
});

test("Stop: the helper refuses at once, fails in-flight calls, reports it, and Resume clears it", async (t) => {
  const { env, home } = sandbox(t);
  const { host, seen } = fakeFirefox(t, env, (m) => ({ ok: true, result: m.cmd === "tabs_list" ? [] : "done" }));
  await waitFor(() => fs.existsSync(socketPath(home)));
  const rpc = mcpClient(t, env);
  await rpc("initialize", INIT);
  const status = async () => JSON.parse(textOf(await rpc("tools/call", { name: "connection_status", arguments: {} })));
  const STOP = /The user pressed Stop in Firefox/;

  assert.strictEqual((await status()).stopped, false);

  host.stdin.write(encode({ type: "stopped", stopped: true }));
  await waitFor(async () => (await status()).stopped === true);
  const s = await status();
  assert.match(s.advice, STOP);

  const before = seen.length;
  for (const name of ["screenshot", "tab_open"]) {
    const r = await rpc("tools/call", { name, arguments: name === "tab_open" ? { url: "https://example.com" } : {} });
    assert.strictEqual(r.result.isError, true);
    assert.match(textOf(r), STOP);
  }
  const batch = await rpc("tools/call", { name: "batch", arguments: { actions: [{ tool: "key", args: { keys: "a" } }] } });
  assert.strictEqual(batch.result.isError, true);
  assert.match(textOf(batch), STOP);
  assert.strictEqual(seen.length, before, "nothing reached Firefox");
  assert.strictEqual((await rpc("tools/call", { name: "tabs_list", arguments: {} })).result.isError, undefined);

  host.stdin.write(encode({ type: "stopped", stopped: false }));
  await waitFor(async () => (await status()).stopped === false);
  assert.strictEqual(textOf(await rpc("tools/call", { name: "scroll", arguments: { direction: "down" } })), "done");
});

test("Stop: a call already waiting on Firefox fails the moment Stop is pressed", async (t) => {
  const { env, home } = sandbox(t);
  const { host, seen } = fakeFirefox(t, env, () => null);
  await waitFor(() => fs.existsSync(socketPath(home)));
  const rpc = mcpClient(t, env);
  await rpc("initialize", INIT);
  const pending = rpc("tools/call", { name: "scroll", arguments: { direction: "down" } });
  await waitFor(() => seen.some((m) => m.cmd === "scroll"));
  host.stdin.write(encode({ type: "stopped", stopped: true }));
  const r = await pending;
  assert.strictEqual(r.result.isError, true);
  assert.match(textOf(r), /The user pressed Stop in Firefox/);
});

test("a helper told Stop is on at hello (add-on reconnect) starts stopped", async (t) => {
  const { env, home } = sandbox(t);
  const host = spawn(process.execPath, [INDEX, "host", "/some/manifest.json", "latchkey@personal.local"], { env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => host.kill());
  host.stdin.write(encode({ type: "hello", version: "1.9.0", stopped: true }));
  await waitFor(() => fs.existsSync(socketPath(home)));
  const rpc = mcpClient(t, env);
  await rpc("initialize", INIT);
  const r = await rpc("tools/call", { name: "screenshot", arguments: {} });
  assert.match(textOf(r), /The user pressed Stop in Firefox/);
});

test("connection_status reports whether the add-on asks before acting, from hello and later changes", async (t) => {
  const { env, home } = sandbox(t);
  const host = spawn(process.execPath, [INDEX, "host", "/some/manifest.json", "latchkey@personal.local"], { env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => host.kill());
  host.stdin.write(encode({ type: "hello", version: "1.9.0", stopped: false, ask: true }));
  await waitFor(() => fs.existsSync(socketPath(home)));
  const rpc = mcpClient(t, env);
  await rpc("initialize", INIT);
  const status = async () => JSON.parse(textOf(await rpc("tools/call", { name: "connection_status", arguments: {} })));
  assert.strictEqual((await status()).ask_before_acting, true);
  host.stdin.write(encode({ type: "ask_mode", ask: false }));
  await waitFor(async () => (await status()).ask_before_acting === false);
});

test("host exits and removes its socket when Firefox closes stdin", async (t) => {
  const { env, home } = sandbox(t);
  const { host } = fakeFirefox(t, env, () => null);
  await waitFor(() => fs.existsSync(socketPath(home)));
  const exited = new Promise((r) => host.once("exit", r));
  host.stdin.end();
  assert.strictEqual(await exited, 0);
  if (posix) assert.ok(!fs.existsSync(socketPath(home)));
});

test("open_local serves approved files only", async (t) => {
  const { env, home } = sandbox(t);
  const site = fs.mkdtempSync(path.join(os.tmpdir(), "cff-site-"));
  t.after(() => fs.rmSync(site, { recursive: true, force: true }));
  fs.writeFileSync(path.join(site, "index.html"), "<h1>hi</h1>");
  fakeFirefox(t, env, (m) => {
    if (m.cmd === "local_config") return { ok: true, result: { enabled: true, folders: [site] } };
    if (m.cmd === "tab_open") return { ok: true, result: { tabId: 9, url: m.args!.url } };
    return { ok: false, error: "unexpected" };
  });
  await waitFor(() => fs.existsSync(socketPath(home)));
  const rpc = mcpClient(t, env);
  await rpc("initialize", INIT);

  const opened = JSON.parse(textOf(await rpc("tools/call", { name: "open_local", arguments: { path: path.join(site, "index.html") } })));
  assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/local\/[0-9a-f]{32}\/0\/index\.html$/);

  const get = (url: string, headers: http.OutgoingHttpHeaders = {}) => new Promise<{ code: number | undefined; body: string }>((resolve, reject) => {
    http.get(url, { headers }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ code: res.statusCode, body: b })); }).on("error", reject);
  });
  assert.deepStrictEqual(await get(opened.url), { code: 200, body: "<h1>hi</h1>" });
  assert.strictEqual((await get(opened.url.replace("/0/index.html", "/0/..%2f..%2fetc/passwd"))).code, 400);
  assert.strictEqual((await get(opened.url.replace(/local\/[0-9a-f]+/, "local/" + "0".repeat(32)))).code, 404);
  assert.strictEqual((await get(opened.url, { Host: "evil.example" })).code, 403);

  const outside = await rpc("tools/call", { name: "open_local", arguments: { path: __filename } });
  assert.strictEqual(outside.result.isError, true);
});

function rawClient(home: string, lines: unknown[]): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(socketPath(home));
    let got = "";
    s.setEncoding("utf8");
    s.on("connect", () => lines.forEach((l) => s.write(`${JSON.stringify(l)}\n`)));
    s.on("data", (d) => (got += d));
    s.on("close", () => resolve(got));
    setTimeout(() => { s.destroy(); }, 1500);
  });
}

test("host refuses clients without the right token", async (t) => {
  const { env, home } = sandbox(t);
  const { seen } = fakeFirefox(t, env, () => ({ ok: true, result: [] }));
  await waitFor(() => fs.existsSync(socketPath(home)));

  const noHello = await rawClient(home, [{ id: 1, cmd: "tabs_list", args: {} }]);
  assert.match(noHello, /Not authorised/);
  const wrong = await rawClient(home, [{ type: "hello", token: "nope" }, { id: 1, cmd: "tabs_list", args: {} }]);
  assert.match(wrong, /Run `node connector\/dist\/index\.js install` in the Latchkey folder again/);
  assert.strictEqual(seen.length, 0, "nothing reached the add-on");
});

test("host refuses everyone when it has no token", async (t) => {
  const { env, home } = sandbox(t);
  fs.rmSync(path.join(home, "bridge-token"));
  fakeFirefox(t, env, () => null);
  await waitFor(() => fs.existsSync(socketPath(home)));
  fs.writeFileSync(path.join(home, "bridge-token"), "ab".repeat(32));
  const r = await rawClient(home, [{ type: "hello", token: "ab".repeat(32) }, { id: 1, cmd: "tabs_list", args: {} }]);
  assert.match(r, /Not authorised/);
});

test("host only forwards commands the tools use", async (t) => {
  const { env, home } = sandbox(t);
  const { seen } = fakeFirefox(t, env, () => ({ ok: true, result: "x" }));
  await waitFor(() => fs.existsSync(socketPath(home)));
  const r = await rawClient(home, [
    { type: "hello", token: "ab".repeat(32) },
    { id: 7, cmd: "local_config", args: {} },
    { id: 8, cmd: "tabs_list", args: {} },
  ]);
  assert.match(r, /"id":7,"ok":false,"error":"Command not allowed: local_config"/);
  assert.match(r, /"id":8,"ok":true/);
  assert.deepStrictEqual(seen.map((m) => m.cmd), ["tabs_list"]);
});

test("a losing host leaves the winner's socket alone", async (t) => {
  if (!posix) return;
  const { env, home } = sandbox(t);
  fakeFirefox(t, env, () => null);
  await waitFor(() => fs.existsSync(socketPath(home)));
  const loser = spawn(process.execPath, [INDEX, "host", "/m.json", "latchkey@personal.local"], { env, stdio: ["pipe", "ignore", "ignore"] });
  assert.strictEqual(await new Promise((r) => loser.once("exit", r)), 1);
  assert.ok(fs.existsSync(socketPath(home)));
});

test("shutdown with a wrong token is refused", async (t) => {
  const { env, home } = sandbox(t);
  const { host } = fakeFirefox(t, env, () => null);
  await waitFor(() => fs.existsSync(socketPath(home)));
  let exited = false;
  host.once("exit", () => { exited = true; });
  const r = await rawClient(home, [{ type: "shutdown", token: "nope" }]);
  assert.match(r, /Not authorised/);
  await new Promise((res) => setTimeout(res, 200));
  assert.ok(!exited, "host keeps running");
});

test("shutdown with the token now on disk stops the host", async (t) => {
  const { env, home } = sandbox(t);
  const { host } = fakeFirefox(t, env, () => null);
  await waitFor(() => fs.existsSync(socketPath(home)));
  const exited = new Promise((r) => host.once("exit", r));
  const fresh = "cd".repeat(32);
  fs.writeFileSync(path.join(home, "bridge-token"), fresh);
  await rawClient(home, [{ type: "shutdown", token: fresh }]);
  assert.strictEqual(await exited, 0);
  if (posix) assert.ok(!fs.existsSync(socketPath(home)));
});

test("install restarts a running host", async (t) => {
  const { env, home } = sandbox(t);
  const { host } = fakeFirefox(t, env, () => null);
  await waitFor(() => fs.existsSync(socketPath(home)));
  const exited = new Promise((r) => host.once("exit", r));
  const moz = fs.mkdtempSync(path.join(os.tmpdir(), "cff-moz-"));
  t.after(() => fs.rmSync(moz, { recursive: true, force: true }));
  const install = spawn(process.execPath, [INDEX, "install", "--no-claude"], { env: { ...env, LATCHKEY_MOZ_DIR: moz }, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  install.stdout.on("data", (d) => (out += d));
  assert.strictEqual(await new Promise((r) => install.once("exit", r)), 0);
  assert.strictEqual(await exited, 0);
  assert.match(out, /reconnects by itself/);
});

test("pointer tools are forwarded with their arguments and zoom comes back as an image", async (t) => {
  const { env, home } = sandbox(t);
  const { seen } = fakeFirefox(t, env, (m) => {
    if (m.cmd === "zoom") return { ok: true, result: { data: "iVBORw0KGgo=", region: { x: 10, y: 20, width: 100, height: 50 }, outWidth: 200, outHeight: 100, tabId: 3 } };
    return { ok: true, result: `did ${m.cmd}` };
  });
  await waitFor(() => fs.existsSync(socketPath(home)));
  const rpc = mcpClient(t, env);
  await rpc("initialize", INIT);

  assert.strictEqual(textOf(await rpc("tools/call", { name: "hover", arguments: { ref: "r4" } })), "did hover");
  await rpc("tools/call", { name: "drag", arguments: { from_x: 1, from_y: 2, to_ref: "r9", steps: 4 } });
  await rpc("tools/call", { name: "resize_window", arguments: { width: 800, height: 600 } });
  const zoom = await rpc("tools/call", { name: "zoom", arguments: { x: 10, y: 20, width: 100, height: 50, scale: 2 } });
  assert.deepStrictEqual(zoom.result.content[0], { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
  assert.match(zoom.result.content[1].text, /^zoom of 100x50 at 10,20 → 200x100 PNG \(tabId 3\)$/);

  const bad = await rpc("tools/call", { name: "drag", arguments: { from_x: 1, from_y: 2 } });
  assert.strictEqual(bad.result.isError, true);
  assert.deepStrictEqual(seen.map((m) => [m.cmd, m.args]), [
    ["hover", { ref: "r4" }],
    ["drag", { from_x: 1, from_y: 2, to_ref: "r9", steps: 4 }],
    ["resize_window", { width: 800, height: 600 }],
    ["zoom", { x: 10, y: 20, width: 100, height: 50, scale: 2 }],
  ]);
});

test("console messages are forwarded, and dialogs the add-on answered follow the next result", async (t) => {
  const { env, home } = sandbox(t);
  const dialog = 'Dialog: confirm("Delete 3 items?") → OK';
  const { seen } = fakeFirefox(t, env, (m) => {
    if (m.cmd === "read_console_messages") return { ok: true, result: "Console for https://a.test/ (captured since 14:02:11):\n[14:02:12.104] ERROR boom" };
    if (m.cmd === "click") return { ok: true, result: `clicked\n${dialog}` };
    if (m.cmd === "scroll") return { ok: true, result: { scrolled: true, dialogs: [dialog, 'Dialog: alert("Saved") → dismissed'] } };
    if (m.cmd === "screenshot") return { ok: true, result: { data: "iVBORw0KGgo=", width: 10, height: 10, tabId: 1, dialogs: [dialog] } };
    return { ok: false, error: "unexpected" };
  });
  await waitFor(() => fs.existsSync(socketPath(home)));
  const rpc = mcpClient(t, env);
  await rpc("initialize", INIT);

  const log = await rpc("tools/call", { name: "read_console_messages", arguments: { level: "errors", contains: "boom", limit: 5, clear: true } });
  assert.match(textOf(log), /ERROR boom/);
  assert.deepStrictEqual(seen[0]!.args, { level: "errors", contains: "boom", limit: 5, clear: true });
  assert.strictEqual((await rpc("tools/call", { name: "read_console_messages", arguments: { pattern: "(a+)+" } })).result.isError, true);

  const click = await rpc("tools/call", { name: "click", arguments: { x: 1, y: 1 } });
  assert.strictEqual(textOf(click), `clicked\n${dialog}`);

  const scroll = await rpc("tools/call", { name: "scroll", arguments: { direction: "down" } });
  assert.deepStrictEqual(JSON.parse(textOf(scroll)), { scrolled: true });
  assert.strictEqual(scroll.result.content[1].text, `${dialog}\nDialog: alert("Saved") → dismissed`);

  const shot = await rpc("tools/call", { name: "screenshot", arguments: {} });
  assert.strictEqual(shot.result.content[0].type, "image");
  assert.strictEqual(shot.result.content.at(-1).text, dialog);
});

test("file_upload forwards only local addresses and names, never file bytes or paths; the network log is forwarded", async (t) => {
  const { env, home } = sandbox(t);
  const site = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cff-up-")));
  t.after(() => fs.rmSync(site, { recursive: true, force: true }));
  fs.writeFileSync(path.join(site, "report.pdf"), "SECRET-BYTES");
  const { seen } = fakeFirefox(t, env, (m) => {
    if (m.cmd === "local_config") return { ok: true, result: { enabled: true, uploads: true, folders: [site] } };
    if (m.cmd === "file_upload") return { ok: true, result: "set 1 file on file input" };
    if (m.cmd === "read_network_requests") return { ok: true, result: "Network for https://a.test/:\n14:02:12.330 GET 200 xhr 84ms https://a.test/api?token=[redacted]" };
    return { ok: false, error: "unexpected" };
  });
  await waitFor(() => fs.existsSync(socketPath(home)));
  const rpc = mcpClient(t, env);
  await rpc("initialize", INIT);

  const ok = await rpc("tools/call", { name: "file_upload", arguments: { ref: "r3", paths: [path.join(site, "report.pdf")] } });
  assert.strictEqual(textOf(ok), "set 1 file on file input");
  const sent = seen.find((m) => m.cmd === "file_upload")!;
  assert.deepStrictEqual(Object.keys(sent.args!).sort(), ["files", "ref"]);
  const files = (sent.args as Record<string, unknown>).files as { url: string; name: string; size: number }[];
  assert.match(files[0]!.url, /^http:\/\/127\.0\.0\.1:\d+\/local\/[0-9a-f]{32}\/0\/report\.pdf$/);
  assert.deepStrictEqual([files[0]!.name, files[0]!.size], ["report.pdf", 12]);
  assert.ok(!JSON.stringify(sent).includes("SECRET-BYTES"));
  assert.ok(!JSON.stringify(sent).includes(site));

  const outside = await rpc("tools/call", { name: "file_upload", arguments: { ref: "r3", paths: [__filename] } });
  assert.strictEqual(outside.result.isError, true);
  assert.match(textOf(outside), /Options/);
  assert.strictEqual(seen.filter((m) => m.cmd === "file_upload").length, 1, "the refused upload never reached Firefox");

  const net = await rpc("tools/call", { name: "read_network_requests", arguments: { url_contains: "api", status: "2xx", clear: true } });
  assert.match(textOf(net), /token=\[redacted\]/);
  assert.deepStrictEqual(seen.find((m) => m.cmd === "read_network_requests")!.args, { url_contains: "api", status: "2xx", clear: true });
});
