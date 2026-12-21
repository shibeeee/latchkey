import { TOOL_MAP, checkArgs } from "./tools";
import { isHistoryStep, normalizeWebUrl, originOf } from "./util";
import { errorResult, type ToolContent, type ToolResult } from "./results";
import type { StepOutcome } from "./call";
import type { Forwarder } from "./link";

export interface Action { tool: string; args?: Record<string, unknown> }
type RunStep = (link: Forwarder, name: string, args: Record<string, unknown>, expectHost?: string) => Promise<StepOutcome>;
interface Pin { tabId?: number; origin?: string }

const MAX_IMAGES = 4;
const MAX_WAIT_S = 60;
const DEADLINE_MS = 180_000; // room for one 60 s permission question on top of the work
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const FORBIDDEN = new Set(["batch", "connection_status"]);
const IMAGE_TOOLS = new Set(["screenshot", "zoom"]);
export const INPUT_TOOLS = new Set(["click", "type", "key", "form_input", "scroll", "hover", "drag", "file_upload"]);
const MOVES_TAB = new Set(["tab_open", "tab_select", "navigate"]);

function validate(actions: Action[]): string {
  let images = 0;
  let waited = 0;
  for (const [i, { tool: name, args = {} }] of actions.entries()) {
    const at = `step ${i + 1} (${name})`;
    const tool = TOOL_MAP.get(name);
    if (!tool) return `${at}: unknown tool`;
    if (FORBIDDEN.has(name)) return `${at}: ${name} can't be used inside a batch`;
    const problem = checkArgs(tool, args);
    if (problem) return `${at}: ${problem}`;
    if (IMAGE_TOOLS.has(name) && ++images > MAX_IMAGES) return `${at}: at most ${MAX_IMAGES} screenshot or zoom steps per batch`;
    if (name === "wait" && (waited += args.seconds as number) > MAX_WAIT_S) return `${at}: wait totals more than ${MAX_WAIT_S} s`;
  }
  return "";
}

// The step's text comes first so its image is preceded by its label.
function stepBlocks(label: string, result: ToolResult): ToolContent[] {
  const texts = result.content.flatMap((c) => (c.type === "text" ? [c.text] : []));
  const images = result.content.filter((c) => c.type === "image");
  return [{ type: "text", text: `${label} ${texts.join(" ")}`.trimEnd() }, ...images];
}

// Keeps the output under the cap; `cut` says the cap was hit.
function capText(blocks: ToolContent[], room: number): { blocks: ToolContent[]; used: number; cut: boolean } {
  let used = 0;
  let cut = false;
  const out = blocks.map((b): ToolContent => {
    if (b.type !== "text") return b;
    const left = Math.max(0, room - used);
    if (b.text.length <= left) { used += b.text.length; return b; }
    cut = true;
    used += left;
    return { type: "text", text: `${b.text.slice(0, left)}\n... [output cut: a batch returns at most ${MAX_TEXT_BYTES / 1024 / 1024} MB of text]` };
  });
  return { blocks: out, used, cut };
}

async function tabHost(link: Forwarder, tabId?: number): Promise<Pin> {
  const r = (await link.forward("tab_host", tabId === undefined ? {} : { tabId })) as { tabId?: number; origin?: string | null };
  return { tabId: r.tabId, origin: r.origin ?? undefined };
}

export async function runBatch(link: Forwarder, actions: Action[], run: RunStep, now: () => number = Date.now): Promise<ToolResult> {
  const invalid = validate(actions);
  if (invalid) return errorResult(`Invalid batch, nothing was run. ${invalid}.`);
  let pin: Pin;
  try {
    pin = await tabHost(link, actions[0]!.args?.tabId as number | undefined);
  } catch (e) {
    return errorResult(`Nothing was run. ${(e as Error).message}`);
  }
  const started = now();
  const total = actions.length;
  const content: ToolContent[] = [];
  let textUsed = 0;
  const stop = (i: number): ToolResult => {
    const rest = total - i - 1;
    const skipped = rest ? `${rest} later step${rest > 1 ? "s were" : " was"} not run` : "no later steps to skip";
    content.push({ type: "text", text: `batch stopped at step ${i + 1} of ${total}; ${skipped}.` });
    return { content, isError: true };
  };
  for (const [i, { tool: name, args: given = {} }] of actions.entries()) {
    const label = `[${i + 1}/${total} ${name}]`;
    if (now() - started > DEADLINE_MS) {
      content.push({ type: "text", text: `${label} Error: batch stopped: ${DEADLINE_MS / 1000} s limit` });
      return stop(i);
    }
    let args = given;
    if ("tabId" in TOOL_MAP.get(name)!.inputSchema.properties && name !== "tab_select" && name !== "tab_close") {
      try {
        if (args.tabId === undefined) args = pin.tabId === undefined ? args : { ...args, tabId: pin.tabId };
        else if (args.tabId !== pin.tabId) pin = await tabHost(link, args.tabId as number);
      } catch (e) {
        content.push({ type: "text", text: `${label} Error: ${(e as Error).message}` });
        return stop(i);
      }
    }
    const { result, raw } = await run(link, name, args, INPUT_TOOLS.has(name) ? pin.origin : undefined);
    const capped = capText(stepBlocks(label, result), MAX_TEXT_BYTES - textUsed);
    textUsed += capped.used;
    content.push(...capped.blocks);
    if (result.isError) return stop(i);
    if (capped.cut) return stop(i);
    if (MOVES_TAB.has(name)) {
      const r = (raw ?? {}) as { tabId?: unknown; url?: unknown; site?: unknown };
      const tabId = typeof r.tabId === "number" ? r.tabId : pin.tabId;
      const landed = originOf(r.url ?? r.site);
      if (name !== "tab_select") {
        // The pin follows the page that was asked for. A redirect elsewhere ends the batch instead of moving the pin.
        const wanted = isHistoryStep(args.url) ? pin.origin : originOf(normalizeWebUrl(args.url));
        if (landed === undefined || (landed !== wanted && !isHttpsUpgrade(wanted, landed))) {
          const there = landed ?? "a page that isn't an ordinary website";
          content.push({ type: "text", text: `${label} Error: the tab ended up on ${there}${wanted ? ` instead of ${wanted}` : ""}. Stopped so later steps don't act on a site that wasn't asked for. Look at the tab, then continue.` });
          return stop(i);
        }
      }
      pin = { tabId, origin: landed };
    }
  }
  content.push({ type: "text", text: `batch done: ${total} step${total > 1 ? "s" : ""}` });
  return { content };
}

// http://site → https://site is the same site being secured, so it shouldn't stop a batch; the reverse still does.
export function isHttpsUpgrade(wanted: string | undefined, landed: string): boolean {
  return wanted !== undefined && wanted.startsWith("http://") && landed === `https://${wanted.slice("http://".length)}`;
}
