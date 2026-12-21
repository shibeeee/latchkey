// scheme + host + port, with one leading "www." dropped, so www.example.com and example.com match but
// http://example.com, https://example.com and example.com:8443 do not.
export function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return `${u.protocol}//${u.hostname.toLowerCase().replace(/^www\./, "")}${u.port ? `:${u.port}` : ""}`;
  } catch { return undefined; }
}

// How a site is shown to the user. An address without encryption keeps its http://.
export const siteName = (site: string): string => site.replace(/^https:\/\//, "");
