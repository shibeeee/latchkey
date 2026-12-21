import { $, HELPER_HINTS, INSTALL_COMMAND, type AuditEntry, type BridgeStatus } from "./setup";

function showStatus(st: BridgeStatus | null): void {
  const hero = $("hero");
  if (!st) { hero.dataset.state = "off"; $("status").textContent = "Not responding"; $("detail").textContent = ""; return; }
  $<HTMLInputElement>("enabled").checked = st.enabled;
  if (!st.enabled) { hero.dataset.state = "off"; $("status").textContent = "Paused"; $("detail").textContent = "Switch on to let Claude in"; }
  else if (st.connected) { hero.dataset.state = "connected"; $("status").textContent = "Connected"; $("detail").textContent = "Claude can use this Firefox"; }
  else { hero.dataset.state = "waiting"; $("status").textContent = "Not connected"; $("detail").textContent = "Open Setup & help to install the helper"; }
  $("stopRow").hidden = !(st.enabled && st.stopped);
  if (st.enabled && st.stopped) { hero.dataset.state = "stopped"; $("status").textContent = "Stopped"; $("detail").textContent = "Claude is paused until you resume"; }
  const err = st.enabled && !st.connected && st.problem ? HELPER_HINTS[st.problem] : "";
  $("err").textContent = err;
  $("err").hidden = !err;
}

function auditItem(e: AuditEntry): HTMLLIElement {
  const li = document.createElement("li");
  const t = document.createElement("span"); t.className = "t"; t.textContent = `${new Date(e.time).toLocaleTimeString()} `;
  const c = document.createElement("span"); c.className = "c"; c.textContent = `${e.cmd} `;
  const s = document.createElement("span"); s.textContent = (e.summary || "") + (e.url ? `  @ ${e.url}` : "");
  li.append(t, c, s);
  return li;
}

interface TabLine { tabId?: number; title: string; site: string }
interface Permissions { ask: boolean; allowed: TabLine[]; pending: TabLine[] }

function tabItem(t: TabLine, buttons: [string, string, boolean][]): HTMLLIElement {
  const li = document.createElement("li");
  const what = document.createElement("div"); what.className = "what";
  const title = document.createElement("b"); title.textContent = t.site.replace(/^https?:\/\//, "");
  const host = document.createElement("span"); host.textContent = t.tabId === undefined ? "In tabs Claude opened" : t.title || "Your tab";
  what.append(title, host);
  li.append(what);
  for (const [label, type, allow] of buttons) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn"; b.textContent = label;
    b.addEventListener("click", async (e) => {
      if (!e.isTrusted) return;
      await browser.runtime.sendMessage({ type, tabId: t.tabId, site: t.site, allow }).catch(() => {});
      refresh();
    });
    li.append(b);
  }
  return li;
}

function showPermissions(p: Permissions | null): void {
  const on = !!p && p.ask;
  $("permBox").hidden = !on;
  if (!p || !on) return;
  $("pending").replaceChildren(...p.pending.map((t) => tabItem(t, [["Allow", "ask_answer", true], ["Don't allow", "ask_answer", false]])));
  $("allowed").replaceChildren(...p.allowed.map((t) => tabItem(t, [["Revoke", "revoke", false]])));
  $("permEmpty").hidden = p.pending.length + p.allowed.length > 0;
}

async function refresh(): Promise<void> {
  showStatus(await browser.runtime.sendMessage({ type: "status" }).catch(() => null));
  showPermissions(await browser.runtime.sendMessage({ type: "permissions" }).catch(() => null));

  const { localEnabled = false, localFolders = [], audit = [] } =
    (await browser.storage.local.get(["localEnabled", "localFolders", "audit"])) as { localEnabled?: boolean; localFolders?: string[]; audit?: AuditEntry[] };
  $<HTMLInputElement>("localEnabled").checked = !!localEnabled;
  $("localInfo").textContent = localFolders.length ? `${localFolders.length} approved` : "none approved yet";

  const ol = $("audit");
  ol.replaceChildren(...audit.slice(-20).reverse().map(auditItem));
  if (!audit.length) { const li = document.createElement("li"); li.className = "empty"; li.textContent = "No actions yet."; ol.append(li); }
}

$("enabled").addEventListener("change", async (ev) => {
  await browser.storage.local.set({ enabled: (ev.target as HTMLInputElement).checked });
  setTimeout(refresh, 300);
});
$("localEnabled").addEventListener("change", async (ev) => {
  await browser.storage.local.set({ localEnabled: (ev.target as HTMLInputElement).checked });
  setTimeout(refresh, 200);
});
$("resume").addEventListener("click", async (e) => {
  if (!e.isTrusted) return;
  showStatus(await browser.runtime.sendMessage({ type: "control", action: "resume" }).catch(() => null));
});
$("copy").addEventListener("click", async () => {
  let note: string;
  try { await navigator.clipboard.writeText(INSTALL_COMMAND); note = "Copied. Paste it into a terminal."; }
  catch { note = "Copy failed. Use Setup & help."; }
  $("copied").textContent = note;
  setTimeout(() => { $("copied").textContent = ""; }, 3000);
});
$("opts").addEventListener("click", (e) => { e.preventDefault(); browser.runtime.openOptionsPage(); window.close(); });

browser.runtime.sendMessage({ type: "retry" }).catch(() => {});
refresh();
setInterval(refresh, 1000);
