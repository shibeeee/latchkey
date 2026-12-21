import { originOf } from "./origin";

// What Claude may read and act on. Memory only. A tab the user opened is approved by itself, for the site it was on,
// and loses that when it moves to another site. For tabs Claude opened (or that were opened from one) the site is
// approved instead, until Firefox closes.
export function createApprovals() {
  const tabs = new Map<number, string>(); // the user's tab -> its approved site
  const sites = new Set<string>(); // approved for all of Claude's own tabs
  const unasked = new Set<string>(); // the ones among them that were allowed because Claude opened them
  const refused = new Set<string>(); // the user said no, so only the user can allow them again
  const own = new Set<number>();
  const visits = new Map<number, { site: string | undefined; n: number }>();

  return {
    own: (tabId: number): void => { own.add(tabId); },
    isOwn: (tabId: number): boolean => own.has(tabId),
    grant(tabId: number, site: string): void {
      if (!own.has(tabId)) { tabs.set(tabId, site); return; }
      sites.add(site);
      unasked.delete(site);
      refused.delete(site);
    },
    // Claude is opening this address itself, and the user chose not to be asked about those.
    opened(url: string): void {
      const site = originOf(url);
      if (site === undefined || sites.has(site) || refused.has(site)) return;
      sites.add(site);
      unasked.add(site);
    },
    refuse: (site: string): void => { refused.add(site); },
    dropOpened(): void { for (const s of unasked) sites.delete(s); unasked.clear(); },
    check(tabId: number, url: string | undefined): boolean {
      const site = originOf(url);
      if (own.has(tabId)) return site !== undefined && sites.has(site);
      if (site !== undefined && tabs.get(tabId) === site) return true;
      tabs.delete(tabId);
      return false;
    },
    // Counts the tab's moves between sites, so a command can tell that it left and came back.
    visit(tabId: number, url: string | undefined): number {
      const site = originOf(url);
      const v = visits.get(tabId);
      if (v && v.site === site) return v.n;
      const n = (v?.n ?? 0) + 1;
      visits.set(tabId, { site, n });
      return n;
    },
    onUrl(tabId: number, url: string | undefined): void {
      this.visit(tabId, url);
      if (tabs.has(tabId)) this.check(tabId, url);
    },
    revokeTab: (tabId: number): void => { tabs.delete(tabId); },
    revokeSite: (site: string): void => { sites.delete(site); unasked.delete(site); refused.add(site); },
    forget(tabId: number): void { tabs.delete(tabId); own.delete(tabId); visits.delete(tabId); },
    clear(): void { tabs.clear(); sites.clear(); unasked.clear(); refused.clear(); },
    tabs: (): [number, string][] => [...tabs],
    sites: (): string[] => [...sites],
  };
}

export type Approvals = ReturnType<typeof createApprovals>;
