import { $, type BridgeStatus } from "./setup";
import { siteName } from "./lib/origin";

interface Line { tabId?: number; site: string; title: string; own?: boolean }
interface Permissions { ask: boolean; auto: boolean; allowed: Line[]; pending: Line[] }
interface View { state: "connected" | "stopped" | "waiting"; title: string; detail: string; action?: "Resume" | "Turn on" | "Open setup" }

function view(st: BridgeStatus | null, ask: boolean, auto: boolean): View {
  if (!st) return { state: "waiting", title: "Not responding", detail: "Close this and open it again. If that doesn't help, restart Firefox." };
  if (!st.enabled) return { state: "waiting", title: "Turned off", detail: "Claude can't reach this Firefox.", action: "Turn on" };
  if (st.stopped) return { state: "stopped", title: "Stopped", detail: "Claude can't do anything until you resume.", action: "Resume" };
  if (st.connected) return { state: "connected", title: "Connected", detail: ask ? (auto ? "Claude asks, except for sites it opens itself." : "Claude asks before it uses a site.") : "Claude can use every tab without asking." };
  if (st.problem === "missing") return { state: "waiting", title: "Helper not found", detail: "Firefox can't find the helper on this computer.", action: "Open setup" };
  if (st.problem) return { state: "waiting", title: "Helper stopped", detail: "The helper closed unexpectedly. Installing it again usually fixes this.", action: "Open setup" };
  return { state: "waiting", title: "Connecting", detail: "Looking for the helper on this computer." };
}

// Only touches the page when something changed, so screen readers don't repeat it and keyboard focus stays put.
const drawn = new Map<string, string>();
function changed(id: string, value: unknown): boolean {
  const key = JSON.stringify(value);
  if (drawn.get(id) === key) return false;
  drawn.set(id, key);
  return true;
}

function button(label: string, name: string, cls: string, msg: object): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button"; b.className = cls; b.textContent = label;
  b.setAttribute("aria-label", name);
  b.addEventListener("click", async (e) => {
    if (!e.isTrusted) return;
    await browser.runtime.sendMessage(msg).catch(() => {});
    refresh();
  });
  return b;
}

function text(tag: string, value: string): HTMLElement {
  const el = document.createElement(tag);
  el.textContent = value;
  return el;
}

function pendingItem(q: Line): HTMLLIElement {
  const li = document.createElement("li");
  const where = q.own ? "in the tabs it opened" : q.title ? `in your tab “${q.title}”` : "in your tab";
  const pair = document.createElement("div"); pair.className = "pair";
  const answer = (allow: boolean): object => ({ type: "ask_answer", tabId: q.tabId, site: q.site, allow });
  pair.append(button("Don't allow", `Don't allow ${siteName(q.site)}`, "btn", answer(false)), button("Allow", `Allow ${siteName(q.site)}`, "btn main", answer(true)));
  li.append(text("b", siteName(q.site)), text("p", `Claude wants to read and act on this site ${where}.`), pair);
  return li;
}

function allowedItem(a: Line): HTMLLIElement {
  const li = document.createElement("li");
  const what = document.createElement("div");
  what.append(text("b", siteName(a.site)), text("small", a.tabId === undefined ? "All tabs Claude opened" : a.title ? `Your tab “${a.title}”` : "Your tab"));
  li.append(what, button("Revoke", `Revoke ${siteName(a.site)}`, "btn text", { type: "revoke", tabId: a.tabId, site: a.site }));
  return li;
}

async function refresh(): Promise<void> {
  const st: BridgeStatus | null = await browser.runtime.sendMessage({ type: "status" }).catch(() => null);
  const p: Permissions | null = await browser.runtime.sendMessage({ type: "permissions" }).catch(() => null);
  const v = view(st, p?.ask !== false, !!p?.auto);
  if (changed("view", v)) {
    document.body.dataset.state = v.state;
    $("status").textContent = v.title;
    $("detail").textContent = v.detail;
    $("action").textContent = v.action ?? "";
    $("action").hidden = !v.action;
    $("stop").hidden = v.state !== "connected";
  }
  const on = !!p?.ask && !!st?.enabled && (st.connected || st.stopped);
  $("pendingBox").hidden = !on || !p.pending.length;
  $("allowedBox").hidden = !on;
  $("autoBox").hidden = !on;
  if (!on) return;
  $<HTMLInputElement>("auto").checked = p.auto;
  if (changed("pending", p.pending)) $("pending").replaceChildren(...p.pending.map(pendingItem));
  if (changed("allowed", p.allowed)) $("allowed").replaceChildren(...p.allowed.map(allowedItem));
  $("allowedNote").textContent = p.allowed.length ? "" : "No sites yet.";
}

const control = (action: "stop" | "resume") => browser.runtime.sendMessage({ type: "control", action }).catch(() => {});

$("stop").addEventListener("click", async (e) => {
  if (!e.isTrusted) return;
  await control("stop");
  await refresh();
  $("action").focus();
});
$("action").addEventListener("click", async (e) => {
  if (!e.isTrusted) return;
  switch ($("action").textContent) {
    case "Resume": await control("resume"); break;
    case "Turn on": await browser.storage.local.set({ enabled: true }); break;
    default: await browser.tabs.create({ url: browser.runtime.getURL("setup.html") }); window.close(); return;
  }
  refresh();
});
$<HTMLInputElement>("auto").addEventListener("change", async (e) => {
  const box = e.target as HTMLInputElement;
  if (e.isTrusted) await browser.storage.local.set({ autoAllowOpened: box.checked });
  refresh();
});
$("opts").addEventListener("click", () => { browser.runtime.openOptionsPage(); window.close(); });

browser.runtime.sendMessage({ type: "retry" }).catch(() => {});
refresh();
setInterval(refresh, 1000);
