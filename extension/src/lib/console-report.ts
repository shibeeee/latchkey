export type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug" | "exception";
export type LevelFilter = "all" | "errors" | "warnings";

export interface ConsoleEntry { t: number; level: ConsoleLevel; text: string }

export interface ReportQuery { level?: LevelFilter; contains?: string; limit?: number }

export interface ReportInfo { url: string; since: number; late: boolean; dropped: number }

export const ENTRY_MAX_CHARS = 2000;
export const RING_CAP = 1000;

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
export const clock = (t: number, ms = false): string => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${ms ? `.${pad(d.getMilliseconds(), 3)}` : ""}`;
};

// Clipped through a copy so the slice doesn't keep a huge parent string alive.
// Continuation lines are indented so page text can't pass for a line the add-on wrote.
export const indentLines = (s: string): string => s.replace(/\r\n|[\r\n\u2028\u2029]/g, "\n    ");

export const clip = (s: string, n = ENTRY_MAX_CHARS): string => (s.length > n ? ` ${s.slice(0, n - 1)}…`.slice(1) : s);

const RANK: Record<ConsoleLevel, number> = { debug: 0, log: 0, info: 0, warn: 1, error: 2, exception: 2 };
const MIN_RANK: Record<LevelFilter, number> = { all: 0, warnings: 1, errors: 2 };

export function selectEntries(entries: readonly ConsoleEntry[], { level = "all", contains = "", limit = 100 }: ReportQuery): ConsoleEntry[] {
  const needle = contains.toLowerCase();
  const kept = entries.filter((e) => RANK[e.level] >= MIN_RANK[level] && (!needle || e.text.toLowerCase().includes(needle)));
  return kept.slice(-limit);
}

export function formatReport(entries: readonly ConsoleEntry[], info: ReportInfo, query: ReportQuery): string {
  const note = info.late ? "; Latchkey started watching this page late, reload the tab to capture from page load" : "";
  const dropped = info.dropped ? `, ${info.dropped} dropped` : "";
  const head = `Console for ${info.url} (captured since ${clock(info.since)}${dropped}${note}):`;
  const picked = selectEntries(entries, query);
  if (!picked.length) return `${head}\nNo matching console messages.`;
  return [head, ...picked.map((e) => `[${clock(e.t, true)}] ${e.level === "exception" ? "ERROR" : e.level.toUpperCase()} ${indentLines(e.text)}`)].join("\n");
}
