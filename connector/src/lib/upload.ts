import fs from "node:fs";
import path from "node:path";
import { approvedFolders } from "./local-open";
import { localUrl } from "./local-paths";
import type { Forwarder } from "./link";

export const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

// Turns the model's paths into addresses on the local server, using the same approved-folder rules as open_local
// (realpath, so a symlink out of an approved folder or a ".." path is refused). File bytes never go through the host.
export async function uploadArgs(link: Forwarder, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { info, folders } = await approvedFolders(link);
  if (!info.uploads) {
    throw new Error("File uploads are switched off. In Firefox, open the Latchkey add-on's Options page and, under Local folders, turn on 'Allow Claude to upload files from these folders'. Then ask again.");
  }
  let total = 0;
  const files = (args.paths as string[]).map((p) => {
    const url = localUrl(p, folders, info);
    const st = fs.statSync(path.resolve(p));
    if (!st.isFile()) throw new Error(`${p} is a folder; file_upload takes files.`);
    total += st.size;
    return { url, name: path.basename(p), size: st.size };
  });
  if (total > MAX_TOTAL_BYTES) throw new Error(`The files total ${Math.ceil(total / 1024 / 1024)} MB; the limit is ${MAX_TOTAL_BYTES / 1024 / 1024} MB.`);
  const { paths: _paths, ...rest } = args;
  return { ...rest, files };
}
