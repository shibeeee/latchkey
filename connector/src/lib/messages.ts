export const NOT_CONNECTED =
  "Firefox isn't connected. Check that Firefox is open and the Latchkey add-on is switched on. " +
  "If you haven't installed the helper yet, run `node connector/dist/index.js install` in the Latchkey folder and restart Claude.";

export const REINSTALL = "Run `node connector/dist/index.js install` in the Latchkey folder again, reload the Latchkey add-on, then retry.";

export const ONLY_WEB = "Only normal web addresses (starting with http:// or https://) can be opened. Links to apps, files or Firefox's own pages are blocked for safety.";

export const STOPPED = "The user pressed Stop in Firefox. Ask them how to continue; they can press Resume on the page or in the toolbar popup.";

// Read-only, so they still work while the user has Stop pressed.
export const ALLOWED_WHILE_STOPPED: ReadonlySet<string> = new Set(["connection_status", "tabs_list", "containers_list"]);
