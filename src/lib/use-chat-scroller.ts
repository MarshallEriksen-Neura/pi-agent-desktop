import { useCallback, useRef, type RefObject } from "react";

const PRECISION_GAP_MS = 160;

// A native thumb shrinks to the browser minimum on long transcripts. Grow its
// grab area with the number of loaded rows, independent of virtual height guesses.
export function chatThumbHeight(count: number) {
  return Math.round(32 + 20 * Math.log2(1 + count / 16));
}

function hasNestedScroller(target: EventTarget | null, transcript: HTMLElement) {
  for (let el = target instanceof Element ? target : null; el && el !== transcript; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) {
      return true;
    }
  }
  return false;
}

type WheelTarget = RefObject<{ scrollBy(options: ScrollToOptions): void } | null>;

function attachWheel(node: HTMLElement, target?: WheelTarget) {
  let precisionUntil = 0;

  function onWheel(event: WheelEvent) {
    const mode = event.deltaMode;
    if (!event.cancelable || event.defaultPrevented || event.ctrlKey ||
        event.metaKey || event.altKey || event.shiftKey || !event.deltaY ||
        mode === WheelEvent.DOM_DELTA_PAGE) return;

    // Keep a fine/diagonal gesture native even during its momentum phase.
    const now = performance.now();
    const pixels = mode === WheelEvent.DOM_DELTA_PIXEL;
    if (event.deltaX || (pixels && (Math.abs(event.deltaY) <= 40 || now < precisionUntil))) {
      precisionUntil = now + PRECISION_GAP_MS;
      return;
    }
    if (hasNestedScroller(event.target, node)) return;

    // Only the committed scroll range can be navigated. A restored transcript's
    // virtual estimate may still belong to a different set of messages.
    const height = node.clientHeight;
    const total = node.scrollHeight;
    if (!height || total <= 3 * height) return;
    const boost = Math.min(6, 0.65 * Math.log2(total / height / 3));
    const delta = pixels ? event.deltaY : event.deltaY * (parseFloat(getComputedStyle(node).lineHeight) || 16);
    const weight = pixels ? Math.min(1, (Math.abs(delta) - 40) / 60) : 1;
    // Leave some of the previous screen visible, even in very long sessions.
    const step = Math.min(Math.abs(delta) * (1 + boost * weight), height * 0.8, 800);
    if (step <= Math.abs(delta)) return;

    const receiver = target ? target.current : node;
    if (!receiver) return;
    // One relative input only. Virtuoso owns the position and any compensation
    // for rows that change size while the gesture is in progress.
    const top = Math.min(total - height - node.scrollTop, Math.max(-node.scrollTop, Math.sign(delta) * step));
    event.preventDefault();
    receiver.scrollBy({ top });
  }

  node.addEventListener("wheel", onWheel, { passive: false });
  return () => node.removeEventListener("wheel", onWheel);
}

export function useChatScroller(target?: WheelTarget) {
  const scroller = useRef<HTMLElement | null>(null);
  const detach = useRef<(() => void) | null>(null);
  const scrollerRef = useCallback((node: HTMLElement | Window | null) => {
    detach.current?.();
    scroller.current = node instanceof HTMLElement ? node : null;
    detach.current = scroller.current ? attachWheel(scroller.current, target) : null;
  }, [target]);
  return { scroller, scrollerRef };
}
