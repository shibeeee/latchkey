// Fields Claude must never type into or read: passwords, payment details and one-time codes. Detected from the field's
// type, autocomplete, masking, and its name, id, label, placeholder and ARIA text. Best effort: a page can still
// disguise a field, so the skill also tells Claude to leave these to the user.
const SENSITIVE_HINT = new RegExp([
  "\\bpass(word|wd|code|phrase)?\\b", "\\bpin\\b", "\\bcard ?(number|no|num)\\b", "\\bcc ?(number|num|csc|cvc|cvv|exp)",
  "\\bcvv2?\\b", "\\bcvc\\b", "\\bcsc\\b", "security ?code", "\\bexp(iry|iration)?( date| month| year)?\\b",
  "\\botp\\b", "one ?time ?(code|pass)", "verification ?code", "auth(entication)? ?code", "\\b2fa\\b", "\\bmfa\\b",
  "\\bssn\\b", "social security", "\\biban\\b", "routing ?number", "account ?number",
].join("|"), "i");

function hintText(el: HTMLElement): string {
  const parts = ["name", "id", "autocomplete", "aria-label", "placeholder", "title"].map((a) => el.getAttribute(a) || "");
  try { const labels = (el as HTMLInputElement).labels; if (labels) for (const l of labels) parts.push(l.textContent || ""); } catch { /* not labelable */ }
  const lb = el.getAttribute("aria-labelledby");
  if (lb) for (const id of lb.split(/\s+/)) parts.push(((el.getRootNode() as Document | ShadowRoot).getElementById?.(id) || document.getElementById(id))?.textContent || "");
  // "cardNumber", "card_number" and "card-number" all become "card number"
  return parts.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.[\]]+/g, " ").slice(0, 2000);
}

export function isSensitive(el: HTMLElement | null): boolean {
  if (!el || !el.getAttribute) return false;
  const type = (el.getAttribute("type") || "").toLowerCase();
  const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
  if (el.tagName === "INPUT" && type === "password") return true;
  if (/\bcc-|one-time-code|current-password|new-password/.test(ac)) return true;
  try {
    const masking = getComputedStyle(el).getPropertyValue("-webkit-text-security");
    if (masking && masking !== "none") return true; // a text field drawn as dots, like a password
  } catch { /* ignore */ }
  const editable = el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable ||
    (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color", "hidden"].includes(type));
  return editable && SENSITIVE_HINT.test(hintText(el));
}

// Firefox lets add-ons look into closed shadow roots too.
type Shadowed = Element & { openOrClosedShadowRoot?: ShadowRoot | null };

export function* everyElement(root: ParentNode): Generator<HTMLElement> {
  for (const el of root.querySelectorAll<HTMLElement>("*")) {
    yield el;
    const shadow = (el as Shadowed).openOrClosedShadowRoot ?? el.shadowRoot;
    if (shadow) yield* everyElement(shadow);
  }
}

export interface Box { x: number; y: number; width: number; height: number }

// What one frame of the tab says about itself, measured right before and right after a capture.
export interface FrameScan {
  frame: number;
  doc: string; // differs for every loaded document
  origin: string | undefined;
  scale: number;
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  secret: boolean;
  boxes: Box[];
  frames: { frame: number; box: Box }[];
}

// The areas of the top page to paint over: its sensitive fields, and every embedded frame that holds one at any
// depth or that didn't report back. Undefined when that can't be worked out, so that nothing is returned.
export function coverBoxes(scans: readonly FrameScan[]): Box[] | undefined {
  const byId = new Map(scans.map((s) => [s.frame, s]));
  const top = byId.get(0);
  if (!top) return undefined;
  const reached = new Set<number>([0]);
  const unsafe = (id: number): boolean => {
    const s = byId.get(id);
    if (!s || reached.has(id)) return true;
    reached.add(id);
    return s.frames.map((f) => unsafe(f.frame)).includes(true) || s.secret;
  };
  const boxes = [...top.boxes, ...top.frames.filter((f) => unsafe(f.frame)).map((f) => f.box)];
  if (scans.some((s) => s.secret && !reached.has(s.frame))) return undefined;
  return boxes.filter((b) => b.width > 0 && b.height > 0);
}

const LAYOUT = ["scale", "width", "height", "scrollX", "scrollY"] as const;
export const sameLayout = (a: FrameScan, b: FrameScan): boolean => LAYOUT.every((k) => a[k] === b[k]);

const PAD = 2;

// A box in page pixels as a rectangle in an image that shows `region` at `scale` image pixels per page pixel.
export function toImage(b: Box, region: { x: number; y: number }, scaleX: number, scaleY: number): [number, number, number, number] {
  const left = Math.floor((b.x - PAD - region.x) * scaleX), top = Math.floor((b.y - PAD - region.y) * scaleY);
  const right = Math.ceil((b.x + b.width + PAD - region.x) * scaleX), bottom = Math.ceil((b.y + b.height + PAD - region.y) * scaleY);
  return [left, top, right - left, bottom - top];
}
