import { $, HELPER_HINTS, INSTALL_COMMAND, INSTALL_PROMPT, type BridgeStatus } from "./setup";

const TEXTS: Record<string, string> = { command: INSTALL_COMMAND, prompt: INSTALL_PROMPT };

const EXAMPLES = [
  "Open Wikipedia in Firefox and summarise today's featured article.",
  "Look through my open tabs and tell me which shop has the cheapest price for the thing I'm comparing.",
  "Fill in the form on this page with my name, email and address. Show me before you submit anything.",
  "Go to my inbox tab and list the emails from this week that need a reply.",
];

function render(): void {
  for (const el of document.querySelectorAll<HTMLElement>("[data-show]")) el.textContent = TEXTS[el.dataset.show ?? ""] ?? "";
}

async function copyFrom(button: HTMLButtonElement): Promise<void> {
  const text = button.dataset.build ? TEXTS[button.dataset.build] ?? "" : button.dataset.text ?? "";
  const label = button.textContent;
  let note = "Copied.";
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const pre = button.previousElementSibling;
    if (pre) getSelection()?.selectAllChildren(pre);
    note = "Copy didn't work. The text is selected: press Ctrl+C (Cmd+C on Mac).";
  }
  $("live").textContent = note;
  button.textContent = note === "Copied." ? "Copied" : "Press Ctrl+C";
  setTimeout(() => { button.textContent = label; }, 2500);
}

function renderExamples(): void {
  for (const text of EXAMPLES) {
    const li = document.createElement("li");
    const q = document.createElement("q");
    q.textContent = text;
    const b = document.createElement("button");
    b.className = "btn";
    b.type = "button";
    b.textContent = "Copy";
    b.dataset.text = text;
    b.setAttribute("aria-label", `Copy: ${text}`);
    li.append(q, b);
    $("prompts").append(li);
  }
}

const WAITING = { state: "waiting", title: "Waiting for the helper", sub: "Two steps, once. This page updates by itself." } as const;

interface View { state: "waiting" | "paused" | "stopped" | "connected"; title: string; sub: string; err?: string }

function view(st: BridgeStatus | null): View {
  if (!st) return WAITING;
  if (!st.enabled) return { state: "paused", title: "Turned off", sub: "Claude can't reach this Firefox." };
  if (st.stopped) return { state: "stopped", title: "Stopped", sub: "You pressed Stop. Press Resume in the toolbar popup to continue." };
  if (st.connected) return { state: "connected", title: "Connected", sub: "The helper is running. If you just added it to Claude, restart your Claude app." };
  if (st.problem === "missing") return { ...WAITING, title: "Set up Latchkey" }; // a first run, not an error
  return { ...WAITING, err: st.problem ? HELPER_HINTS[st.problem] : undefined };
}

let shown = "";

async function refreshStatus(): Promise<void> {
  const st: BridgeStatus | null = await browser.runtime.sendMessage({ type: "status" }).catch(() => null);
  const v = view(st);
  if (JSON.stringify(v) === shown) return; // so screen readers don't hear it every second
  shown = JSON.stringify(v);
  document.body.dataset.state = v.state;
  $("status-title").textContent = v.title;
  $("status-sub").textContent = v.sub;
  $("status-err").textContent = v.err || "";
  $("status-err").hidden = !v.err;
  $("resume").hidden = v.state !== "paused";
  $("try").hidden = v.state !== "connected";
}

$("resume").addEventListener("click", async () => {
  await browser.storage.local.set({ enabled: true });
  setTimeout(refreshStatus, 300);
});

$("another").addEventListener("click", () => {
  const other = $<HTMLDetailsElement>("other");
  other.classList.add("shown");
  other.open = true;
  $("another").hidden = true;
  other.scrollIntoView({ block: "nearest" });
});

document.addEventListener("click", (e) => {
  const b = (e.target as Element).closest<HTMLButtonElement>("button[data-build], button[data-text]");
  if (b) copyFrom(b);
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.enabled) refreshStatus();
});

renderExamples();
render();
browser.runtime.sendMessage({ type: "retry" }).catch(() => {});
refreshStatus();
setInterval(refreshStatus, 1000);
