import fs from "node:fs";
import net from "node:net";
import { VERSION, log } from "./config";
import { appDir, endpoint, readToken } from "./paths";
import { encode, createDecoder } from "./frame";
import { createRouter } from "./router";
import { createLocal } from "./local";

function nothingListening(target: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(target);
    probe.once("connect", () => { probe.destroy(); resolve(false); });
    probe.once("error", () => resolve(true));
  });
}

async function listen(server: net.Server, dir: string): Promise<{ target: string; ino: number | null }> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = endpoint(dir);
  const unixSocket = process.platform !== "win32";
  if (unixSocket) {
    fs.chmodSync(dir, 0o700);
    if (fs.existsSync(target)) {
      if (!(await nothingListening(target))) throw new Error("another Latchkey helper is already running");
      fs.unlinkSync(target); // stale socket from a crashed helper
    }
  }
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(target, resolve); });
  if (unixSocket) fs.chmodSync(target, 0o600);
  return { target, ino: unixSocket ? fs.statSync(target).ino : null };
}

export function runHost(): void {
  const token = readToken(appDir());
  if (!token) log("No bridge token found; refusing MCP connections until the install command is run again.");
  const router = createRouter((msg) => process.stdout.write(encode(msg)), token, { currentToken: () => readToken(appDir()), onShutdown: () => shutdown() });
  const local = createLocal((cmd, args) => router.ask(cmd, args));
  router.local.handle = local.info;
  const server = net.createServer((socket) => router.attach(socket));
  let socketPath: string | null = null;
  let socketIno: number | null = null;

  function removeOwnSocket(): void {
    if (!socketPath || socketIno === null) return;
    try { if (fs.statSync(socketPath).ino === socketIno) fs.unlinkSync(socketPath); } catch {}
  }

  function shutdown(): void {
    router.closeAll();
    local.close();
    server.close();
    removeOwnSocket();
    process.exit(0);
  }

  process.stdin.on("data", createDecoder((m) => router.fromAddon(m), () => log("Ignored an unreadable message from Firefox."), (n) => { log(`Firefox announced a ${n}-byte message; stopping.`); shutdown(); }));
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.stdout.on("error", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  listen(server, appDir()).then(
    ({ target, ino }) => { socketPath = target; socketIno = ino; process.stdout.write(encode({ type: "ready", version: VERSION })); log(`Helper ${VERSION} ready.`); },
    (e: Error) => { log(`Couldn't start: ${e.message}`); process.exit(1); },
  );
}
