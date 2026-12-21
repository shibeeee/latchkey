import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { VERSION, HOST_NAME, EXTENSION_ID, MCP_NAME } from "./config";
import { appDir, manifestTargets, checkAppDir, tokenFile, readToken, endpoint } from "./paths";

const WIN = process.platform === "win32";
const REG_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
// dist/lib/install.js -> the package root, which holds dist/, package.json and LICENSE.
const PACKAGE_ROOT = path.join(__dirname, "..", "..");
const out = (text: string): void => void process.stdout.write(`${text}\n`);

function copyApp(dir: string): string {
  const dest = path.join(dir, "app");
  if (fs.existsSync(dest) && fs.realpathSync(dest) === fs.realpathSync(PACKAGE_ROOT)) return dest;
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const name of ["dist", "package.json", "LICENSE"]) {
    if (fs.existsSync(path.join(PACKAGE_ROOT, name))) fs.cpSync(path.join(PACKAGE_ROOT, name), path.join(dest, name), { recursive: true });
  }
  return dest;
}

const shQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

const batEsc = (s: string): string => s.replace(/%/g, "%%");

const launcherFile = (dir: string): string => path.join(dir, WIN ? "host.bat" : "host.sh");
const entryFile = (dir: string): string => path.join(dir, "app", "dist", "index.js");
const samePath = (a: unknown, b: string): boolean => typeof a === "string" && (WIN ? path.resolve(a).toLowerCase() === b.toLowerCase() : path.resolve(a) === b);

function writeLauncher(dir: string, entry: string): string {
  const file = launcherFile(dir);
  if (WIN) {
    fs.writeFileSync(file, `@echo off\r\n"${batEsc(process.execPath)}" "${batEsc(entry)}" host %*\r\n`);
    return file;
  }
  fs.writeFileSync(file, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(entry)} host "$@"\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function ensurePipeName(dir: string): void {
  const file = path.join(dir, "pipe-name");
  if (!fs.existsSync(file)) fs.writeFileSync(file, `\\\\.\\pipe\\claude-for-firefox-${crypto.randomBytes(8).toString("hex")}\n`, { mode: 0o600 });
}

function writeToken(dir: string): void {
  const file = tokenFile(dir);
  fs.writeFileSync(file, `${crypto.randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  if (!WIN) fs.chmodSync(file, 0o600);
}

// A helper that is still running holds the old code and the old token. Ask it to exit; Firefox then starts the new
// one by itself. Resolves when the helper has gone, or after a second; nothing running is not an error.
function stopRunningHost(dir: string): Promise<void> {
  return new Promise((resolve) => {
    const token = readToken(dir);
    let target: string;
    try { target = endpoint(dir); } catch { return resolve(); }
    if (!token) return resolve();
    const s = net.connect(target);
    const done = () => { clearTimeout(timer); s.destroy(); resolve(); };
    const timer = setTimeout(done, 1000);
    s.once("connect", () => s.write(`${JSON.stringify({ type: "shutdown", token })}\n`));
    s.on("error", done);
    s.on("close", done);
    s.resume();
  });
}

const reg = (): string => path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");

// The registry is only searched, never parsed: reg.exe prints names with accents in an encoding that can't be compared.
const useRegistry = WIN && !process.env.CLAUDE_FOR_FIREFOX_MOZ_DIR;
const regFinds = (...args: string[]): boolean => spawnSync(reg(), ["query", REG_KEY, ...args], { stdio: "ignore", cwd: os.tmpdir() }).status === 0;
const regIsOurs = (file: string): boolean => regFinds("/d", "/e", "/f", file);

const manifestFile = (target: string): string => path.join(target, `${HOST_NAME}.json`);

function manifestIsOurs(file: string, dir: string): boolean {
  try { return samePath((JSON.parse(fs.readFileSync(file, "utf8")) as { path?: unknown }).path, launcherFile(dir)); } catch { return false; }
}

const claudeConfig = (): string => path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json");

// Who holds our name among the user's own servers in Claude Code. Reads its settings, never writes them.
function serverOwner(dir: string): "nobody" | "us" | "someone else" | "unknown" {
  let text: string;
  try { text = fs.readFileSync(claudeConfig(), "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "nobody" : "unknown"; }
  try {
    const servers = (JSON.parse(text.replace(/^\uFEFF/, "")) as { mcpServers?: Record<string, { args?: unknown }> }).mcpServers ?? {};
    if (!Object.hasOwn(servers, MCP_NAME)) return "nobody";
    const args = servers[MCP_NAME]?.args;
    return Array.isArray(args) && samePath(args[0], entryFile(dir)) ? "us" : "someone else";
  } catch { return "unknown"; }
}

// Runs before anything is written, so a conflict leaves the computer exactly as it was.
function assertNoConflict(dir: string, withClaude: boolean): void {
  const targets = manifestTargets({ appFolder: dir }).map((t) => manifestFile(t.dir));
  const taken = targets.find((f) => fs.existsSync(f) && !manifestIsOurs(f, dir));
  if (taken) throw new Error(`${taken} belongs to another copy of this helper. Uninstall that copy first. Nothing was changed.`);
  if (useRegistry && regFinds() && !regIsOurs(targets[0]!)) throw new Error(`The registry key ${REG_KEY} belongs to another copy of this helper. Uninstall that copy first. Nothing was changed.`);
  if (!withClaude) return;
  const owner = serverOwner(dir);
  if (owner === "someone else") throw new Error(`Claude Code already has an MCP server named "${MCP_NAME}" that this copy didn't add. Rename or remove it yourself, or install with --no-claude. Nothing was changed.`);
  if (owner === "unknown") throw new Error(`Couldn't read ${claudeConfig()} to check for an MCP server named "${MCP_NAME}". Fix that file, or install with --no-claude. Nothing was changed.`);
}

function writeManifests(dir: string, launcher: string): { name: string; file: string }[] {
  const manifest = { name: HOST_NAME, description: "Claude for Firefox", path: launcher, type: "stdio", allowed_extensions: [EXTENSION_ID] };
  const written = manifestTargets({ appFolder: dir }).map(({ name, dir: target }) => {
    fs.mkdirSync(target, { recursive: true });
    const file = manifestFile(target);
    fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    return { name, file };
  });
  if (useRegistry) {
    const r = spawnSync(reg(), ["add", REG_KEY, "/ve", "/t", "REG_SZ", "/d", written[0]!.file, "/f"], { stdio: "ignore", cwd: dir });
    if (r.status !== 0) throw new Error("Couldn't register the helper with Firefox in the Windows registry.");
  }
  return written;
}

// No shell on Windows (claude there is a .cmd file), so the command is printed for the user instead of run.
const claude = (args: string[], dir: string) => spawnSync("claude", args, { stdio: "ignore", cwd: fs.existsSync(dir) ? dir : os.tmpdir() });
const claudeAvailable = (dir: string): boolean => { const r = claude(["--version"], dir); return !r.error && r.status === 0; };
const addCommand = (entry: string): string => `claude mcp add ${MCP_NAME} -s user -- "${process.execPath}" "${entry}"`;

function registerWithClaude(dir: string, entry: string): void {
  if (WIN) return out("Add it to Claude Code by running this in a terminal:\n\n  " + addCommand(entry) + "\n");
  if (!claudeAvailable(dir)) {
    out("Claude Code wasn't found on this computer. When you have it, run:\n\n  " + addCommand(entry) + "\n");
    return;
  }
  if (serverOwner(dir) === "us") claude(["mcp", "remove", MCP_NAME, "-s", "user"], dir);
  const r = claude(["mcp", "add", MCP_NAME, "-s", "user", "--", process.execPath, entry], dir);
  if (r.status === 0) out("Added Claude for Firefox to Claude Code.");
  else out("Couldn't add it to Claude Code automatically. Run this yourself:\n\n  " + addCommand(entry) + "\n");
}

export interface InstallOptions { claude?: boolean }

export async function install({ claude: withClaude = true }: InstallOptions = {}): Promise<void> {
  const dir = appDir();
  checkAppDir(dir);
  assertNoConflict(dir, withClaude);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!WIN) fs.chmodSync(dir, 0o700);
  const entry = path.join(copyApp(dir), "dist", "index.js");
  if (WIN) ensurePipeName(dir);
  writeToken(dir);
  const launcher = writeLauncher(dir, entry);
  const manifests = writeManifests(dir, launcher);
  await stopRunningHost(dir);
  out(`Claude for Firefox helper ${VERSION} installed.\n\n  Helper:  ${launcher}\n${manifests.map((m) => `  ${m.name}: ${m.file}`).join("\n")}\n\nSet up for: ${manifests.map((m) => m.name).join(", ")}\n`);
  if (withClaude) registerWithClaude(dir, entry);
  out(summary(entry, withClaude));
}

function summary(entry: string, withClaude: boolean): string {
  const json = JSON.stringify({ mcpServers: { [MCP_NAME]: { command: process.execPath, args: [entry] } } }, null, 2);
  return [
    "All done. What's left:",
    "  1. If Firefox is open, it reconnects by itself in a few seconds.",
    "  2. Restart Claude Code (or Claude Desktop) so it picks up the new tools.",
    withClaude && !WIN ? "" : `\nTo add it to Claude Code later:\n  ${addCommand(entry)}`,
    "\nFor Claude Desktop or any other MCP app, add this to its MCP settings:\n",
    json,
  ].filter((l) => l !== "").join("\n");
}

const OWN_ENTRIES = ["app", "bridge.sock", "bridge-token", "pipe-name", "host.sh", "host.bat"];

export function uninstall({ claude: withClaude = true }: InstallOptions = {}): void {
  const dir = appDir();
  checkAppDir(dir);
  if (useRegistry && regIsOurs(manifestFile(manifestTargets({ appFolder: dir })[0]!.dir))) spawnSync(reg(), ["delete", REG_KEY, "/f"], { stdio: "ignore", cwd: fs.existsSync(dir) ? dir : os.tmpdir() });
  for (const { dir: target } of manifestTargets({ all: true, appFolder: dir })) {
    if (manifestIsOurs(manifestFile(target), dir)) fs.rmSync(manifestFile(target), { force: true });
  }
  if (withClaude) {
    const owner = serverOwner(dir);
    const command = `claude mcp remove ${MCP_NAME} -s user`;
    if (owner === "someone else") out(`The MCP server named "${MCP_NAME}" in Claude Code wasn't set up by this copy, so it was left alone.\n`);
    else if (owner === "unknown") out(`Couldn't read ${claudeConfig()}, so Claude Code's settings were left alone. If "${MCP_NAME}" is still listed there, run:\n\n  ${command}\n`);
    else if (owner === "us" && (WIN || !claudeAvailable(dir) || claude(["mcp", "remove", MCP_NAME, "-s", "user"], dir).status !== 0)) out(`To remove it from Claude Code, run:\n\n  ${command}\n`);
  }
  for (const name of OWN_ENTRIES) {
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch (e) { out(`Couldn't remove ${path.join(dir, name)}: ${(e as Error).message}`); }
  }
  try { fs.rmdirSync(dir); } catch { /* not empty or already gone: leave it */ }
  out("Claude for Firefox helper removed. You can also remove the add-on from Firefox.");
}
