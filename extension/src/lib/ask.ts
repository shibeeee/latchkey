export type Answer = "allow" | "deny" | "timeout" | "cancel" | "moved";

export const ASK_TTL_MS = 60_000;
export const DENY_COOLDOWN_MS = 15_000;

export const ACTING_ON_TAB: ReadonlySet<string> = new Set(["click", "type", "key", "form_input", "scroll", "hover", "drag", "file_upload", "navigate", "tab_close"]);
export const READING_TAB: ReadonlySet<string> = new Set(["read_page", "get_page_text", "find", "screenshot", "zoom", "read_console_messages", "read_network_requests"]);

export const NOT_A_SITE = "a page that isn't a website";
export const siteLabel = (site: string | undefined): string => site ?? NOT_A_SITE;

// Names the site only: the tab's title and address stay private until the user allows it.
export function refusalFor(answer: "deny" | "timeout" | "moved", site: string | undefined): string {
  const where = siteLabel(site);
  switch (answer) {
    case "deny": return `The user didn't allow Claude to use this tab (${where}). Ask them how to continue.`;
    case "timeout": return `The user didn't answer in time to let Claude use this tab (${where}). Ask them how to continue.`;
    case "moved": return `Stopped: the tab is no longer on ${where}, or its permission ended. Nothing was done or returned. Call the tool again; the user may be asked about the new site.`;
  }
}

export interface PromptDeps {
  now: () => number;
  schedule: (fn: () => void, ms: number) => () => void;
  onChange?: () => void;
}

export interface Question { tabId: number; site: string | undefined; perSite: boolean }

interface Waiting { promise: Promise<Answer>; finish: (a: Answer) => void; site: string | undefined; tabs: Set<number> }

const keyOf = (q: Question): string => (q.perSite ? `site ${q.site}` : `tab ${q.tabId} ${q.site}`);

// One pending question per tab and site, or per site for Claude's own tabs: requests for the same thing share it.
// "Don't allow" is remembered briefly so a retrying model doesn't raise the same question over and over.
export function createPrompter({ now, schedule, onChange = () => {} }: PromptDeps) {
  const waiting = new Map<string, Waiting>();
  const deniedUntil = new Map<string, number>();

  function request(q: Question): Promise<Answer> {
    const key = keyOf(q);
    const existing = waiting.get(key);
    if (existing) {
      if (!existing.tabs.has(q.tabId)) { existing.tabs.add(q.tabId); onChange(); }
      return existing.promise;
    }
    if ((deniedUntil.get(key) ?? 0) > now()) return Promise.resolve("deny");
    let finish!: (a: Answer) => void;
    const promise = new Promise<Answer>((resolve) => {
      const cancelTimer = schedule(() => finish("timeout"), ASK_TTL_MS);
      finish = (a) => {
        if (waiting.get(key)?.finish !== finish) return;
        cancelTimer();
        waiting.delete(key);
        if (a === "deny") deniedUntil.set(key, now() + DENY_COOLDOWN_MS);
        else deniedUntil.delete(key);
        resolve(a);
        onChange();
      };
    });
    waiting.set(key, { promise, finish, site: q.site, tabs: new Set([q.tabId]) });
    onChange();
    return promise;
  }

  const forTab = (tabId: number): Waiting | undefined => [...waiting.values()].find((w) => w.tabs.has(tabId));

  // The tab went elsewhere or closed. The question ends with its last tab, so it can't be answered for another site.
  function leave(tabId: number, except?: { site: string | undefined }): void {
    for (const w of [...waiting.values()]) {
      if (!w.tabs.has(tabId) || (except && w.site === except.site)) continue;
      w.tabs.delete(tabId);
      if (w.tabs.size) onChange(); else w.finish("moved");
    }
  }

  return {
    request,
    // `site` is the one the user was shown; an answer to an older question is ignored.
    answer(tabId: number, site: string, allow: boolean): boolean {
      const w = forTab(tabId);
      if (!w || siteLabel(w.site) !== site) return false;
      w.finish(allow ? "allow" : "deny");
      return true;
    },
    settleAll(a: Answer): void { for (const w of [...waiting.values()]) w.finish(a); },
    moved: (tabId: number, site: string | undefined): void => leave(tabId, { site }),
    forget: (tabId: number): void => leave(tabId),
    pending: (): { tabId: number; site: string | undefined }[] => [...waiting.values()].map((w) => ({ tabId: [...w.tabs][0]!, site: w.site })),
    tabs: (): number[] => [...waiting.values()].flatMap((w) => [...w.tabs]),
    siteFor: (tabId: number): string | null => { const w = forTab(tabId); return w ? siteLabel(w.site) : null; },
    has: (tabId: number): boolean => !!forTab(tabId),
  };
}

export type Prompter = ReturnType<typeof createPrompter>;
