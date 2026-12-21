export type DialogKind = "alert" | "confirm" | "prompt";
export type DialogMode = "accept" | "dismiss" | "off";

export interface DialogState { until: number; mode: DialogMode }

export interface DialogAnswer { value: boolean | string | null | undefined; label: string }

export const ACTIVE_WINDOW_MS = 120_000;
export const QUEUE_MAX = 20;
export const MESSAGE_MAX = 500;

export const DEFAULT_DIALOG_MODE: DialogMode = "dismiss";
export const REPORT_CAP = 20;
export const TOAST_GAP_MS = 500;

export const isDialogMode = (v: unknown): v is DialogMode => v === "accept" || v === "dismiss" || v === "off";

// null means the real dialog shows: Claude has not touched this tab recently, or the user chose to see them.
export function decide(state: DialogState, now: number, kind: DialogKind, defaultText = ""): DialogAnswer | null {
  if (state.mode === "off" || now >= state.until) return null;
  const ok = state.mode === "accept";
  switch (kind) {
    case "alert": return { value: undefined, label: "dismissed" };
    case "confirm": return { value: ok, label: ok ? "OK" : "Cancel" };
    case "prompt": return ok ? { value: defaultText, label: JSON.stringify(defaultText) } : { value: null, label: "Cancel" };
  }
}

export interface DialogReport { kind: DialogKind; message: string; label: string }

export const dialogLine = (r: DialogReport): string => `Dialog: ${r.kind}(${JSON.stringify(r.message)}) → ${r.label}`;

const SHORT = 80;
// For the note the user sees on the page.
export function toastLine({ kind, message, label }: DialogReport): string {
  const m = message.trim().length > SHORT ? `${message.trim().slice(0, SHORT)}…` : message.trim();
  const said = m ? (kind === "alert" ? `The page said “${m}”. ` : `The page asked “${m}”. `) : "The page opened a pop-up. ";
  return said + (kind === "alert" ? "Latchkey closed it." : `Latchkey answered ${label}.`);
}

// Bounds what a page that fires dialogs in a loop can make the add-on report or show.
export function createReportLimiter(cap = REPORT_CAP, gapMs = TOAST_GAP_MS) {
  const counts = new Map<number, number>();
  const lastToast = new Map<number, number>();
  return {
    newWindow(tabId: number): void { counts.delete(tabId); },
    admit(tabId: number): boolean {
      const n = counts.get(tabId) ?? 0;
      if (n >= cap) return false;
      counts.set(tabId, n + 1);
      return true;
    },
    toastNow(tabId: number, now: number): boolean {
      if (now - (lastToast.get(tabId) ?? -Infinity) < gapMs) return false;
      lastToast.set(tabId, now);
      return true;
    },
    forget(tabId: number): void { counts.delete(tabId); lastToast.delete(tabId); },
    clear(): void { counts.clear(); lastToast.clear(); },
  };
}
