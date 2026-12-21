import { createRing, type Ring } from "./ring";
import { clock, indentLines } from "./console-report";
import { redactUrl } from "./redact-url";
import { originOf } from "./origin";

export const NETWORK_CAP = 500;

export type TypeFilter = "all" | "xhr" | "document" | "script" | "image" | "other";

export interface NetworkQuery { url_contains?: string; type?: TypeFilter; method?: string; status?: string; limit?: number }

// The subset of webRequest details the log reads. Headers are never requested, so they can't appear here.
export interface NetEvent {
  requestId: string;
  tabId: number;
  url: string;
  method: string;
  type: string;
  timeStamp: number;
  statusCode?: number;
  error?: string;
  fromCache?: boolean;
  redirectUrl?: string;
  incognito?: boolean;
  documentUrl?: string;
  frameAncestors?: { url: string }[];
}

// The site of the page a request belongs to: for a page load the address itself, otherwise the top page that made it.
const siteOf = (d: NetEvent): string | undefined => originOf(d.type === "main_frame" ? d.url : d.frameAncestors?.at(-1)?.url ?? d.documentUrl);

interface Entry {
  id: string;
  site: string | undefined;
  t0: number;
  method: string;
  type: string;
  url: string;
  done: boolean;
  status?: number;
  error?: string;
  ms?: number;
  fromCache?: boolean;
  redirect?: string;
}

interface TabLog { ring: Ring<Entry>; since: number }

const KIND: Record<string, TypeFilter> = { xmlhttprequest: "xhr", main_frame: "document", sub_frame: "document", script: "script", image: "image", imageset: "image" };
const kindOf = (type: string): TypeFilter => KIND[type] ?? "other";
const shown = (type: string): string => (kindOf(type) === "other" ? type : kindOf(type));

export function statusMatches(e: Pick<Entry, "status" | "error">, filter: string): boolean {
  if (filter === "failed") return e.error !== undefined;
  if (/^[1-5]xx$/.test(filter)) return e.status !== undefined && String(e.status)[0] === filter[0];
  return e.status !== undefined && String(e.status) === filter;
}

export const statusProblem = (filter: string): string =>
  /^(failed|[1-5]xx|\d{3})$/.test(filter) ? "" : "status must be a code like 404, a class like 4xx, or 'failed'";

function select(entries: readonly Entry[], q: NetworkQuery): Entry[] {
  const needle = (q.url_contains ?? "").toLowerCase();
  const method = q.method?.toUpperCase();
  const kept = entries.filter((e) =>
    (!needle || e.url.toLowerCase().includes(needle)) &&
    (!q.type || q.type === "all" || kindOf(e.type) === q.type) &&
    (!method || e.method === method) &&
    (!q.status || statusMatches(e, q.status)));
  return kept.slice(-(q.limit ?? 100));
}

function line(e: Entry): string {
  const outcome = e.error !== undefined ? `failed ${e.error}` : e.done ? String(e.status ?? "?") : "pending";
  const time = e.ms !== undefined ? ` ${Math.max(0, Math.round(e.ms))}ms` : "";
  return indentLines(`${clock(e.t0, true)} ${e.method} ${outcome} ${shown(e.type)}${time}${e.fromCache ? " (cache)" : ""} ${e.url}${e.redirect ? ` → ${e.redirect}` : ""}`);
}

// One ring per tab, reset when the tab loads a new document. Entries are updated in place as their request finishes.
export function createNetworkLog(cap = NETWORK_CAP) {
  const tabs = new Map<number, TabLog>();

  const find = (tab: TabLog | undefined, id: string): Entry | undefined => tab?.ring.items().findLast((e) => e.id === id);

  function finish(d: NetEvent, change: Partial<Entry>): void {
    const e = find(tabs.get(d.tabId), d.requestId);
    if (e) Object.assign(e, { done: true, ms: d.timeStamp - e.t0, ...change });
  }

  return {
    before(d: NetEvent): void {
      if (d.tabId < 0 || d.incognito) return;
      let tab = tabs.get(d.tabId);
      if (!tab) { tab = { ring: createRing<Entry>(cap), since: d.timeStamp }; tabs.set(d.tabId, tab); }
      // A redirect hop reuses the request id, so it must not wipe the hops before it.
      if (d.type === "main_frame" && !find(tab, d.requestId)) { tab.ring.clear(); tab.since = d.timeStamp; }
      tab.ring.push({ id: d.requestId, site: siteOf(d), t0: d.timeStamp, method: d.method, type: d.type, url: redactUrl(d.url), done: false });
    },
    redirect(d: NetEvent): void {
      finish(d, { status: d.statusCode, redirect: d.redirectUrl ? redactUrl(d.redirectUrl) : undefined });
    },
    complete(d: NetEvent): void {
      finish(d, { status: d.statusCode, fromCache: d.fromCache });
    },
    error(d: NetEvent): void {
      finish(d, { error: d.error ?? "unknown error" });
    },
    remove(tabId: number): void { tabs.delete(tabId); },
    clear(tabId?: number): void { if (tabId === undefined) tabs.clear(); else tabs.get(tabId)?.ring.clear(); },
    // With `site`, requests known to belong to another site's page are left out: only this one was approved.
    read(tabId: number, url: string, q: NetworkQuery, site?: string): string {
      const tab = tabs.get(tabId);
      const dropped = tab?.ring.dropped() ? `, ${tab.ring.dropped()} dropped` : "";
      const head = `Network for ${url}${tab ? ` (captured since ${clock(tab.since)}${dropped})` : ""}:`;
      const items = (tab?.ring.items() ?? []).filter((e) => site === undefined || (e.site === site && (e.type !== "main_frame" || !e.redirect || originOf(e.redirect) === site)) || (e.site === undefined && e.type !== "main_frame"));
      const picked = select(items, q);
      return picked.length ? [head, ...picked.map(line)].join("\n") : `${head}\nNo matching requests.`;
    },
  };
}
