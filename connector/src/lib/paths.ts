import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DIR_NAME = "latchkey";

export function appDir(): string {
  if (process.env.LATCHKEY_HOME) return path.resolve(process.env.LATCHKEY_HOME);
  const home = os.homedir();
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), DIR_NAME);
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", DIR_NAME);
  const xdg = process.env.XDG_DATA_HOME;
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, ".local", "share"), DIR_NAME);
}

const MOZ_FORKS = [
  { name: "Zen", dir: "zen", mac: "Zen" },
  { name: "LibreWolf", dir: "librewolf", mac: "LibreWolf" },
  { name: "Floorp", dir: "floorp", mac: "Floorp" },
  { name: "Waterfox", dir: "waterfox", mac: "Waterfox" },
];

export interface ManifestTarget { name: string; dir: string }

// Where the native messaging manifest goes: [{ name, dir }]. Firefox always; forks only when their profile folder
// exists (or with `all`, for uninstall). On Windows the manifest stays in the app folder and the registry points at it.
export function manifestTargets({ all = false, appFolder = appDir() }: { all?: boolean; appFolder?: string } = {}): ManifestTarget[] {
  if (process.env.LATCHKEY_MOZ_DIR) return [{ name: "Firefox", dir: path.resolve(process.env.LATCHKEY_MOZ_DIR) }];
  if (process.platform === "win32") return [{ name: "Firefox", dir: appFolder }];
  const home = os.homedir();
  const mac = process.platform === "darwin";
  const support = path.join(home, "Library", "Application Support");
  const targets = [{ name: "Firefox", dir: mac ? path.join(support, "Mozilla", "NativeMessagingHosts") : path.join(home, ".mozilla", "native-messaging-hosts") }];
  for (const f of MOZ_FORKS) {
    const parent = mac ? path.join(support, f.mac) : path.join(home, `.${f.dir}`);
    if (all || fs.existsSync(parent)) targets.push({ name: f.name, dir: path.join(parent, mac ? "NativeMessagingHosts" : "native-messaging-hosts") });
  }
  return targets;
}

// Refuses to touch a folder that isn't ours. The env override is the only way around, for tests.
export function checkAppDir(dir: string): void {
  if (path.basename(dir) !== DIR_NAME && !process.env.LATCHKEY_HOME) throw new Error(`Refusing to use ${dir}: expected a folder named ${DIR_NAME}.`);
}

export const tokenFile = (dir: string = appDir()): string => path.join(dir, "bridge-token");

export function readToken(dir: string = appDir()): string | null {
  try { return fs.readFileSync(tokenFile(dir), "utf8").trim() || null; } catch { return null; }
}

// Unix socket path, or on Windows the named pipe recorded at install time. Throws if Windows has no pipe-name yet.
export function endpoint(dir: string = appDir()): string {
  if (process.platform !== "win32") return path.join(dir, "bridge.sock");
  return fs.readFileSync(path.join(dir, "pipe-name"), "utf8").trim();
}
