interface Point { x: number; y: number }

interface DragHooks {
  begin(): void | Promise<void>;
  step(i: number, x: number, y: number): void | Promise<void>;
}

interface ClaudeOverlay {
  wake(): void;
  glide(x: number, y: number): Promise<void> | void;
  ripple(x: number, y: number): void;
  drag(from: Point, to: Point, steps: number, hooks: DragHooks): Promise<void>;
  flashRegion(r: { x: number; y: number; width: number; height: number }): void;
  toast(text: string): void;
  hideForScreenshot(): Promise<void> | void;
  isStopped(): boolean;
  /** True for the overlay's own host element, which Claude must never click, hover or drag. */
  owns(el: Element | null): boolean;
}

interface Window {
  /** Set by content.ts so injecting it twice does nothing. */
  __claudeBridgeLoaded?: boolean;
  /** Set by overlay.ts, which is injected before content.ts. */
  __claudeOverlay?: ClaudeOverlay;
  /** Set by scan.ts in every frame, for screenshots. */
  __claudeScan?: () => import("./lib/sensitive").FrameScan;
  /** Set by hooks.ts, which is registered at document_start and may also be injected late. */
  __claudeHooksLoaded?: boolean;
  /** Firefox only: the page's own window object, without Xray wrappers. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  wrappedJSObject: any;
}

/** Firefox content-script global: defines a function on a page object so page code can call it. */
declare function cloneInto<T>(obj: T, target: object, options?: { cloneFunctions?: boolean }): T;
declare function exportFunction<T extends (...args: never[]) => unknown>(fn: T, target: object, options?: { defineAs?: string }): T;
