import { TOOLS, TOOL_MAP, checkArgs } from "./tools";
import { isHistoryStep, normalizeWebUrl, originOf, sleep } from "./util";
import { ONLY_WEB } from "./messages";
import { textResult, errorResult, zoomResult, type ToolResult, type ZoomData } from "./results";
import { connectionStatus } from "./status";
import { openLocal } from "./local-open";
import { uploadArgs } from "./upload";
import { INPUT_TOOLS, runBatch, type Action } from "./batch";
import type { Forwarder } from "./link";

// The last origin each tab was seen on, from results that carry a url. A single input call is pinned to it, so a tab
// that has since moved to another site is refused instead of receiving input meant for the page Claude last saw.
const seen = new Map<number, string>();
let lastTab: number | undefined;

export function forgetOrigins(): void { seen.clear(); lastTab = undefined; }

function remember(name: string, args: Record<string, unknown>, raw: unknown): void {
  if (name === "tab_close") {
    const id = args.tabId;
    if (typeof id === "number") { seen.delete(id); if (lastTab === id) lastTab = undefined; }
    return;
  }
  if (name === "tabs_list" && Array.isArray(raw)) {
    for (const t of raw) {
      const o = isRecord(t) ? siteOf(t) : undefined;
      if (o && isRecord(t) && typeof t.tabId === "number") seen.set(t.tabId, o);
    }
    return;
  }
  if (typeof raw === "string") {
    // read_page starts with "title | url | viewport WxH"
    const m = name === "read_page" && typeof args.tabId === "number" ? / \| (https?:\/\/[^\s|]+) \| viewport \d+x\d+/.exec(raw.split("\n", 1)[0]!) : null;
    const o = m ? originOf(m[1]) : undefined;
    if (o) seen.set(args.tabId as number, o);
    return;
  }
  if (!isRecord(raw) || typeof raw.tabId !== "number") return;
  const o = siteOf(raw);
  if (!o) return;
  seen.set(raw.tabId, o);
  lastTab = raw.tabId;
}

interface ScreenshotData { data: string; width: number; height: number; tabId: number }

function screenshotResult(result: ScreenshotData): ToolResult {
  return {
    content: [
      { type: "image", data: result.data, mimeType: "image/png" },
      { type: "text", text: `viewport ${result.width}x${result.height} CSS px (tabId ${result.tabId})` },
    ],
  };
}

export interface StepOutcome { result: ToolResult; raw?: unknown }

export const callTool = async (link: Forwarder, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => (await callStep(link, name, args)).result;

// expectHost is set only by batch, after validation: input tools refuse to act on any other host.
export async function callStep(link: Forwarder, name: string, args: Record<string, unknown> = {}, expectHost?: string): Promise<StepOutcome> {
  const tool = TOOL_MAP.get(name);
  if (!tool) return { result: errorResult(`Unknown tool "${name}". Available tools: ${TOOLS.map((t) => t.name).join(", ")}.`) };
  const problem = checkArgs(tool, args);
  if (problem) return { result: errorResult(`Invalid arguments for ${name}: ${problem}.`) };
  try {
    if (name === "batch") return { result: await runBatch(link, args.actions as Action[], callStep) };
    return await dispatch(link, name, args, expectHost);
  } catch (e) {
    return { result: errorResult((e as Error).message || String(e)) };
  }
}

async function dispatch(link: Forwarder, name: string, args: Record<string, unknown>, expectHost?: string): Promise<StepOutcome> {
  if (name === "wait") {
    const seconds = args.seconds as number;
    await sleep(seconds * 1000);
    return { result: textResult(`Waited ${seconds} s.`) };
  }
  if (name === "connection_status") return { result: textResult(await connectionStatus(link)) };
  if (name === "open_local") return { result: textResult(await openLocal(link, args)) };
  if (name === "tab_open" || (name === "navigate" && !isHistoryStep(args.url))) {
    const url = normalizeWebUrl(args.url);
    if (!url) return { result: errorResult(ONLY_WEB) };
    args = { ...args, url };
  }
  if (name === "file_upload") args = await uploadArgs(link, args);
  if (INPUT_TOOLS.has(name) && expectHost === undefined) {
    const tabId = typeof args.tabId === "number" ? args.tabId : lastTab;
    const known = tabId === undefined ? undefined : seen.get(tabId);
    if (known !== undefined) args = { ...args, tabId, _expectHost: known };
  } else if (expectHost !== undefined) args = { ...args, _expectHost: expectHost };
  const raw = await link.forward(name, args);
  remember(name, args, raw);
  if (name === "screenshot") return { result: withDialogs(screenshotResult(raw as ScreenshotData), raw), raw };
  if (name === "zoom") return { result: withDialogs(zoomResult(raw as ZoomData), raw), raw };
  return { result: withDialogs(textResult(stripDialogs(raw)), raw), raw };
}

// Tabs the user hasn't approved come back with their site instead of the full address.
const siteOf = (r: Record<string, unknown>): string | undefined => originOf(r.url ?? r.site);
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const dialogsOf = (raw: unknown): string[] => (isRecord(raw) && Array.isArray(raw.dialogs) ? raw.dialogs.filter((d): d is string => typeof d === "string") : []);

function stripDialogs(raw: unknown): unknown {
  if (!dialogsOf(raw).length) return raw;
  const { dialogs: _dialogs, ...rest } = raw as Record<string, unknown>;
  return rest;
}

// Pop-up dialogs the add-on answered since the last command, as their own text block.
function withDialogs(result: ToolResult, raw: unknown): ToolResult {
  const lines = dialogsOf(raw);
  return lines.length ? { ...result, content: [...result.content, { type: "text", text: lines.join("\n") }] } : result;
}
