import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream";
import crypto from "node:crypto";
import { safeEqual } from "./util";
import { resolveFolders, resolveRequestedFile } from "./local-paths";

const LOCAL_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".flac": "audio/flac",
  ".mp4": "video/mp4", ".webm": "video/webm", ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".pdf": "application/pdf",
};

function parseRange(header: string | undefined, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || ""));
  if (!m || !(m[1] || m[2])) return null;
  const start = Math.max(0, m[1] ? parseInt(m[1], 10) : size - parseInt(m[2]!, 10));
  const end = Math.min(size - 1, m[1] && m[2] ? parseInt(m[2], 10) : size - 1);
  return { start, end };
}

function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, st: fs.Stats): void {
  const headers = {
    "Content-Type": LOCAL_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes",
  };
  const range = parseRange(req.headers.range, st.size);
  if (!range) {
    res.writeHead(200, { ...headers, "Content-Length": st.size });
    return void (req.method === "HEAD" ? res.end() : pipeline(fs.createReadStream(file), res, () => {}));
  }
  const { start, end } = range;
  if (start > end) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return void res.end(); }
  res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
  return void (req.method === "HEAD" ? res.end() : pipeline(fs.createReadStream(file, { start, end }), res, () => {}));
}

interface LocalConfig { enabled: boolean; uploads: boolean; raw: string[] }
export interface LocalInfoResult { enabled: boolean; uploads: boolean; folders: string[]; port: number; key: string }

// Read-only file serving for open_local. The add-on's Options page decides which folders are approved; Firefox
// add-ons can't open file:// addresses themselves. `ask` sends a command to the add-on.
export function createLocal(ask: (cmd: string, args: Record<string, unknown>) => Promise<unknown> | null) {
  const key = crypto.randomBytes(16).toString("hex");
  let server: http.Server | null = null;
  let listening: Promise<void> | null = null;
  let port = 0;
  let cache: { at: number; value: LocalConfig | null } = { at: 0, value: null };

  // At most 3 s old, so turning local folders off in the add-on takes effect at once.
  async function config(): Promise<LocalConfig> {
    if (cache.value && Date.now() - cache.at < 3000) return cache.value;
    const cfg = (await ask("local_config", {})) as { enabled?: unknown; uploads?: unknown; folders?: unknown };
    const value = { enabled: !!cfg.enabled, uploads: !!cfg.enabled && !!cfg.uploads, raw: Array.isArray(cfg.folders) ? cfg.folders.map(String) : [] };
    cache = { at: Date.now(), value };
    return value;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const deny = (code: number, text: string) => { res.writeHead(code, { "Content-Type": "text/plain", "Cache-Control": "no-store" }); res.end(`${text}\n`); };
    const host = String(req.headers.host || "").toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return deny(403, "Forbidden."); // blocks DNS rebinding
    if (req.method !== "GET" && req.method !== "HEAD") return deny(405, "Read-only.");
    const parts = (req.url ?? "").split("?")[0]!.split("/"); // ["", "local", key, n, ...rel]
    if (parts[1] !== "local" || parts.length < 5 || !safeEqual(parts[2] || "", key)) return deny(404, "Not found.");
    let cfg: LocalConfig;
    try { cfg = await config(); } catch { return deny(503, "Firefox isn't connected."); }
    if (!cfg.enabled) return deny(403, "Local folders are turned off in the Latchkey add-on.");
    const found = resolveRequestedFile(resolveFolders(cfg.raw), parts);
    if (found.file === undefined) return deny(found.code, found.text);
    let st: fs.Stats;
    try { st = fs.statSync(found.file); } catch { return deny(404, "Not found."); }
    if (!st.isFile()) return deny(404, "Not found."); // no folder listings
    return sendFile(req, res, found.file, st);
  }

  function listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => handle(req, res).catch(() => { try { res.writeHead(500).end(); } catch {} }));
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => { server = srv; port = (srv.address() as { port: number }).port; resolve(); });
    });
  }

  // The HTTP server exists only while the add-on says local folders are on.
  function stop(): void {
    if (server) server.close();
    server = null;
    listening = null;
  }

  async function info(): Promise<LocalInfoResult> {
    const cfg = await config();
    if (cfg.enabled) await (listening ||= listen().catch((e) => { listening = null; throw e; }));
    else stop();
    return { enabled: cfg.enabled, uploads: cfg.uploads, folders: cfg.raw, port, key };
  }

  return { info, close: stop };
}
