import fs from "node:fs";
import { resolveFolders, localUrl } from "./local-paths";
import type { Forwarder } from "./link";

const isDirectory = (p: string): boolean => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

interface LocalInfo { enabled: boolean; uploads?: boolean; folders: unknown; port: number; key: string }

export async function approvedFolders(link: Forwarder): Promise<{ info: LocalInfo; folders: (string | null)[] }> {
  const info = (await link.forward("local_info", {})) as LocalInfo;
  if (!info.enabled) {
    throw new Error("Local folders are switched off. In Firefox, open the Latchkey add-on's Options page, turn on 'Open files from my folders' under Local folders and list the folders Claude may use.");
  }
  const folders = resolveFolders(info.folders);
  if (!folders.some(Boolean)) throw new Error("No folders are approved yet. In Firefox, open the Latchkey add-on's Options page and list the folders Claude may use under Local folders.");
  return { info, folders };
}

export async function openLocal(link: Forwarder, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { info, folders } = await approvedFolders(link);
  if (isDirectory(String(args.path))) throw new Error("path must be a file (for example a .html page), not a folder.");
  let url = localUrl(args.path, folders, info);
  const params = args.params && typeof args.params === "object" ? (args.params as Record<string, unknown>) : {};
  const q: string[] = [];
  for (const [name, value] of Object.entries(params)) {
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new Error(`Bad parameter name: ${name}`);
    const v = String(value);
    // Values that are paths become addresses (they must be approved too); anything else is passed as text.
    const isPath = /^[a-zA-Z]:[\\/]/.test(v) || v.startsWith("/") || v.startsWith("\\\\");
    const out = isPath ? new URL(localUrl(v, folders, info)).pathname : v;
    q.push(`${encodeURIComponent(name)}=${encodeURIComponent(out)}`);
  }
  if (q.length) url += `?${q.join("&")}`;
  const tab = (await link.forward("tab_open", { url })) as Record<string, unknown>;
  return { ...tab, opened: args.path };
}
