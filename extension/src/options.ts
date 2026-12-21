import { $, type AuditEntry, type BridgeStatus } from "./setup";
import { originOf, siteName } from "./lib/origin";
import { DEFAULT_DIALOG_MODE, isDialogMode } from "./lib/dialog";

const isRootOrHome = (f: string): boolean => /^([a-zA-Z]:)?$|^\/(root|home\/[^/]+|Users\/[^/]+)$|^[a-zA-Z]:[\\/]Users[\\/][^\\/]+$/i.test(f);
const isAbsolute = (f: string): boolean => /^[a-zA-Z]:[\\/]/.test(f) || f.startsWith("/");
const inHiddenFolder = (f: string): boolean => f.split(/[\\/]/).some((s) => s.startsWith(".") && s !== "." && s !== "..");

const middleEllipsis = (s: string, max = 46): string => (s.length <= max ? s : `${s.slice(0, 18)}…${s.slice(-(max - 19))}`);

const enabledBox = $<HTMLInputElement>("localEnabled");
const uploadsBox = $<HTMLInputElement>("uploadsEnabled");
const list = $("folderList");
const addForm = $<HTMLFormElement>("addForm");
const addOpen = $<HTMLButtonElement>("addOpen");
const input = $<HTMLInputElement>("folderInput");
const fieldMsg = $("fieldMsg");
const saved = $("saved");

let folders: string[] = [];
let savedTimer: ReturnType<typeof setTimeout> | undefined;

function syncEnabled(): void {
  const on = enabledBox.checked;
  $("foldersBox").hidden = !on;
  uploadsBox.disabled = !on;
  $("uploadsRow").classList.toggle("disabled", !on);
  $("uploadsHint").hidden = on;
  if (!on) closeForm();
}

function folderRow(path: string): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "folder";
  const code = document.createElement("code");
  code.textContent = middleEllipsis(path);
  code.title = path;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn square";
  remove.setAttribute("aria-label", `Remove ${path}`);
  remove.title = "Remove";
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("class", "icon");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS("http://www.w3.org/2000/svg", "path");
  shape.setAttribute("d", "M7 7l10 10M17 7L7 17");
  icon.append(shape);
  remove.append(icon);
  remove.addEventListener("click", () => { void save(folders.filter((f) => f !== path)); });
  li.append(code, remove);
  return li;
}

function render(): void {
  list.replaceChildren(...folders.map(folderRow));
  list.hidden = folders.length === 0;
  $("folderEmpty").hidden = folders.length > 0;
}

async function save(next: string[]): Promise<void> {
  await browser.storage.local.set({ localFolders: next });
  folders = next;
  render();
  saved.textContent = "Saved";
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { saved.textContent = ""; }, 2000);
}

function showMessage(text: string, warn = false): void {
  fieldMsg.textContent = text;
  fieldMsg.classList.toggle("warn", warn);
  input.setAttribute("aria-invalid", String(!!text && !warn));
}

function openForm(): void {
  addForm.hidden = false;
  addOpen.hidden = true;
  addOpen.setAttribute("aria-expanded", "true");
  input.focus();
}

function closeForm(): void {
  const wasOpen = !addForm.hidden;
  addForm.hidden = true;
  addOpen.hidden = false;
  addOpen.setAttribute("aria-expanded", "false");
  input.value = "";
  showMessage("");
  if (wasOpen) addOpen.focus();
}

async function submit(): Promise<void> {
  const path = input.value.trim().replace(/[\\/]+$/, "");
  if (!path) { showMessage("Enter a folder path."); return; }
  if (!isAbsolute(path)) { showMessage("Use a full path, like C:\\Projects\\my-site or /home/me/my-site."); return; }
  if (isRootOrHome(path)) { showMessage("Too broad. Pick a project folder instead."); return; }
  if (folders.includes(path)) { showMessage("That folder is already in the list."); return; }
  const hidden = inHiddenFolder(path);
  await save([...folders, path]);
  if (hidden) {
    input.value = "";
    showMessage(`Added. Warning: ${path} is inside a hidden folder that may hold secrets.`, true);
    input.focus();
  } else {
    closeForm();
  }
}

addOpen.addEventListener("click", openForm);
$("addCancel").addEventListener("click", closeForm);
addForm.addEventListener("submit", (e) => { e.preventDefault(); void submit(); });
addForm.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closeForm(); } });
input.addEventListener("input", () => { if (!fieldMsg.classList.contains("warn")) showMessage(""); });

async function load(): Promise<void> {
  const { localEnabled = false, localFolders = [], uploadsEnabled = false } = (await browser.storage.local.get(["localEnabled", "localFolders", "uploadsEnabled"])) as { localEnabled?: boolean; localFolders?: string[]; uploadsEnabled?: boolean };
  enabledBox.checked = !!localEnabled;
  uploadsBox.checked = !!uploadsEnabled;
  folders = localFolders;
  syncEnabled();
  render();
}
void load();

enabledBox.addEventListener("change", async () => {
  await browser.storage.local.set({ localEnabled: enabledBox.checked });
  syncEnabled();
});
uploadsBox.addEventListener("change", () => { browser.storage.local.set({ uploadsEnabled: uploadsBox.checked }); });

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.localEnabled) { enabledBox.checked = !!changes.localEnabled.newValue; syncEnabled(); }
  if (changes.localFolders) { folders = (changes.localFolders.newValue as string[] | undefined) ?? []; render(); }
});

const askBox = $<HTMLInputElement>("askBeforeActing");
const autoBox = $<HTMLInputElement>("autoAllowOpened");
function syncAsk(): void {
  autoBox.disabled = !askBox.checked;
  $("autoRow").classList.toggle("disabled", !askBox.checked);
}
browser.storage.local.get(["askBeforeActing", "autoAllowOpened"]).then(({ askBeforeActing, autoAllowOpened }) => {
  askBox.checked = askBeforeActing !== false;
  autoBox.checked = autoAllowOpened === true;
  syncAsk();
});
askBox.addEventListener("change", () => { browser.storage.local.set({ askBeforeActing: askBox.checked }); syncAsk(); });
autoBox.addEventListener("change", () => { browser.storage.local.set({ autoAllowOpened: autoBox.checked }); });

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.autoAllowOpened) autoBox.checked = changes.autoAllowOpened.newValue === true;
});

const windowsBox = $<HTMLInputElement>("allowWindows");
browser.storage.local.get("allowWindows").then(({ allowWindows }) => { windowsBox.checked = allowWindows === true; });
windowsBox.addEventListener("change", () => { browser.storage.local.set({ allowWindows: windowsBox.checked }); });

const connectBox = $<HTMLInputElement>("enabled");
connectBox.addEventListener("change", () => { browser.storage.local.set({ enabled: connectBox.checked }); });

function connectionText(st: BridgeStatus | null): string {
  if (!st) return "Not responding.";
  if (!st.enabled) return "Off. Claude can't reach this Firefox.";
  if (st.stopped) return "Stopped. Press Resume in the toolbar popup to continue.";
  if (st.connected) return "Connected.";
  return st.problem === "missing" ? "The helper isn't installed yet." : "Looking for the helper.";
}

const DID: Record<string, string> = {
  tabs_list: "Listed tabs", tab_open: "Opened", tab_select: "Switched to", tab_close: "Closed", navigate: "Loaded", resize_window: "Resized the window", containers_list: "Listed containers",
  read_page: "Read", get_page_text: "Read", find: "Searched", screenshot: "Took a picture of", zoom: "Took a picture of", read_console_messages: "Read the console of", read_network_requests: "Read the network log of",
  click: "Clicked on", hover: "Pointed at", drag: "Dragged on", type: "Typed on", key: "Pressed a key on", form_input: "Filled in a field on", scroll: "Scrolled", file_upload: "Attached files on", open_local: "Opened a local file", wait: "Waited",
};
const NO_SITE: ReadonlySet<string> = new Set(["tabs_list", "resize_window", "containers_list", "open_local", "wait"]);

function auditItem(e: AuditEntry): HTMLLIElement {
  const li = document.createElement("li");
  const time = document.createElement("span");
  time.textContent = new Date(e.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  // For a page Claude opened or loaded, the log's address is where the user was; the new one is in the arguments.
  const site = originOf(/^(tab_open|navigate)$/.test(e.cmd) ? /"url":"([^"]+)"/.exec(e.summary)?.[1] ?? e.url : e.url);
  const where = e.summary === "private window" ? " a private window" : NO_SITE.has(e.cmd) ? "" : site ? ` ${siteName(site)}` : " a page";
  const what = document.createElement("div");
  what.textContent = `${DID[e.cmd] ?? e.cmd}${where}${e.summary.startsWith("ERROR") ? " (refused or failed)" : ""}`;
  li.title = [e.cmd, e.summary, e.url].filter(Boolean).join(" · ");
  li.append(time, what);
  return li;
}

let auditShown = "";
async function refreshStatus(): Promise<void> {
  const st: BridgeStatus | null = await browser.runtime.sendMessage({ type: "status" }).catch(() => null);
  if (st) connectBox.checked = st.enabled;
  const line = connectionText(st);
  if ($("connection").textContent !== line) $("connection").textContent = line;
  const { audit = [] } = (await browser.storage.local.get("audit")) as { audit?: AuditEntry[] };
  const recent = audit.slice(-20).reverse();
  $("auditClear").hidden = !recent.length;
  if (auditShown === JSON.stringify(recent) && auditShown) return;
  auditShown = JSON.stringify(recent);
  $("audit").replaceChildren(...recent.map(auditItem));
  if (!recent.length) { const li = document.createElement("li"); li.className = "none"; li.textContent = "Nothing yet."; $("audit").append(li); }
}
$("auditClear").addEventListener("click", async () => { await browser.storage.local.set({ audit: [] }); await refreshStatus(); });
void refreshStatus();
setInterval(refreshStatus, 1000);

const modeInputs = document.querySelectorAll<HTMLInputElement>("input[name=dialogMode]");
browser.storage.local.get("dialogMode").then(({ dialogMode }) => {
  const mode = isDialogMode(dialogMode) ? dialogMode : DEFAULT_DIALOG_MODE;
  for (const i of modeInputs) i.checked = i.value === mode;
});
for (const i of modeInputs) i.addEventListener("change", () => { if (i.checked) browser.storage.local.set({ dialogMode: i.value }); });
