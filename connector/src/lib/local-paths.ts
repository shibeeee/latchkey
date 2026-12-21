import fs from "node:fs";
import path from "node:path";

export function inside(folder: string, p: string): boolean {
  const norm = (x: string) => (process.platform === "win32" ? x.toLowerCase() : x);
  const f = norm(folder.endsWith(path.sep) ? folder : folder + path.sep);
  return norm(p + path.sep).startsWith(f);
}

// Positions stay stable (null for a missing folder) because addresses carry the folder's index.
export function resolveFolders(list: unknown): (string | null)[] {
  return (Array.isArray(list) ? list : []).map((f) => {
    try { return fs.realpathSync(path.resolve(String(f))); } catch { return null; }
  });
}

export type RequestedFile = { file: string; code?: undefined; text?: undefined } | { file?: undefined; code: number; text: string };

export function resolveRequestedFile(folders: (string | null)[], parts: string[]): RequestedFile {
  const folder = folders[parseInt(parts[3] ?? "", 10)];
  if (!folder || !/^\d+$/.test(parts[3] ?? "")) return { code: 404, text: "Not found." };
  let rel: string[];
  try { rel = parts.slice(4).map((x) => decodeURIComponent(x)); } catch { return { code: 400, text: "Bad address." }; }
  if (rel.some((x) => x === ".." || x.includes("\\") || x.includes("/") || x.includes("\0"))) return { code: 400, text: "Bad address." };
  let file: string;
  try { file = fs.realpathSync(path.join(folder, ...rel)); } catch { return { code: 404, text: "Not found." }; }
  if (!inside(folder, file)) return { code: 403, text: "Outside the approved folder." };
  return { file };
}

// Folders end in "/" so pages can load files relative to them.
export function localUrl(p: unknown, folders: (string | null)[], info: { port: number; key: string }): string {
  let real: string;
  try { real = fs.realpathSync(path.resolve(String(p))); } catch { throw new Error(`Couldn't find ${p} on this computer.`); }
  const i = folders.findIndex((f) => f && inside(f, real));
  if (i < 0) throw new Error(`${p} isn't inside a folder you approved. In Firefox, open the Latchkey add-on's Options page and add its folder under Local folders.`);
  const rel = path.relative(folders[i]!, real).split(path.sep).filter(Boolean).map(encodeURIComponent).join("/");
  const dir = fs.statSync(real).isDirectory();
  return `http://127.0.0.1:${info.port}/local/${info.key}/${i}/${rel}${dir && rel ? "/" : ""}`;
}
