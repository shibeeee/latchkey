// Injected into every frame around a screenshot: reports where the sensitive fields and embedded frames are, so
// background.ts can paint over them in the image. The page itself is never changed.
import { originOf } from "./lib/origin";
import { everyElement, isSensitive, type Box, type FrameScan } from "./lib/sensitive";

(() => {
  if (window.__claudeScan) return;
  const doc = `${Date.now()}-${Math.random()}`;

  function boxOf(el: HTMLElement): Box {
    const rects = [el.getBoundingClientRect()];
    if (!["INPUT", "SELECT", "TEXTAREA", "IFRAME", "FRAME", "OBJECT", "EMBED"].includes(el.tagName)) {
      const range = document.createRange(); // text that spills out of an editable element
      range.selectNodeContents(el);
      rects.push(range.getBoundingClientRect());
    }
    const shown = rects.filter((r) => r.width > 0 && r.height > 0);
    if (!shown.length) return { x: 0, y: 0, width: 0, height: 0 };
    const x = Math.min(...shown.map((r) => r.left)), y = Math.min(...shown.map((r) => r.top));
    return { x, y, width: Math.max(...shown.map((r) => r.right)) - x, height: Math.max(...shown.map((r) => r.bottom)) - y };
  }

  window.__claudeScan = (): FrameScan => {
    const boxes: Box[] = [];
    const frames: FrameScan["frames"] = [];
    let secret = false;
    for (const el of everyElement(document)) {
      if (/^(IFRAME|FRAME|OBJECT|EMBED)$/.test(el.tagName)) {
        const frame = browser.runtime.getFrameId(el);
        if (frame >= 0 || /FRAME$/.test(el.tagName)) frames.push({ frame, box: boxOf(el) });
      } else if (isSensitive(el)) {
        secret = true;
        boxes.push(boxOf(el));
      }
    }
    return {
      frame: browser.runtime.getFrameId(window), doc, origin: originOf(location.href), scale: visualViewport?.scale ?? 1,
      width: innerWidth, height: innerHeight, scrollX, scrollY, secret, boxes, frames,
    };
  };
})();
