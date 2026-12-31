import { useCallback, useLayoutEffect, useRef } from "react";

const EASE_MS = 135;
const PRECISION_GAP_MS = 160;

function hasNestedScroller(target: EventTarget | null, transcript: HTMLElement) {
  for (let el = target instanceof Element ? target : null; el && el !== transcript; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) {
      return true;
    }
  }
  return false;
}

function attachWheel(node: HTMLElement, content: HTMLElement | null) {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let height = 0;
  let boost = 0;
  let precisionUntil = 0;
  let frame: number | null = null;
  let remaining = 0;
  let lastFrame = 0;
  let end = 0;

  function stop() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    remaining = 0;
  }

  function updateHeight(total: number) {
    const screens = height ? total / height : 0;
    boost = screens > 3 ? Math.min(3, 0.65 * Math.log2(screens / 3)) : 0;
    if (!boost) stop();
  }

  // Virtuoso reports its virtual height. The plain remote transcript has a
  // real content wrapper whose size also changes when images finish loading.
  function measure() {
    height = node.clientHeight;
    updateHeight(node.scrollHeight);
  }
  const observer = new ResizeObserver(measure);
  observer.observe(node);
  if (content) observer.observe(content);
  measure();

  function tick(now: number) {
    frame = null;
    // Ease only the unconsumed distance so row measurements can adjust scrollTop.
    const timeLeft = Math.max(0, end - now);
    const ratio = Math.min(1, timeLeft / (end - lastFrame));
    const next = Math.round(remaining * ratio ** 3);
    node.scrollTop += remaining - next;
    remaining = next;
    lastFrame = now;
    if (remaining) frame = requestAnimationFrame(tick);
  }

  function onWheel(event: WheelEvent) {
    const mode = event.deltaMode;
    if (!boost || !event.cancelable || event.defaultPrevented || event.ctrlKey ||
        event.metaKey || event.altKey || event.shiftKey || !event.deltaY ||
        mode === WheelEvent.DOM_DELTA_PAGE) return stop();

    // WheelEvent has no device type. Keep a fine/diagonal gesture native even
    // when its momentum produces larger deltas later in the same gesture.
    const now = performance.now();
    const pixels = mode === WheelEvent.DOM_DELTA_PIXEL;
    if (event.deltaX || (pixels && (Math.abs(event.deltaY) <= 40 || now < precisionUntil))) {
      precisionUntil = now + PRECISION_GAP_MS;
      return stop();
    }
    if (hasNestedScroller(event.target, node)) return stop();

    const delta = pixels ? event.deltaY : event.deltaY * (parseFloat(getComputedStyle(node).lineHeight) || 16);
    const weight = pixels ? Math.min(1, (Math.abs(delta) - 40) / 60) : 1;
    const step = Math.min(Math.abs(delta) * (1 + boost * weight), height * 0.75);
    if (step <= Math.abs(delta)) return stop();

    event.preventDefault();
    if (reducedMotion.matches) {
      stop();
      node.scrollTop += Math.sign(delta) * step;
      return;
    }
    if (delta * remaining < 0) stop();
    // Merge successive notches into one animation with a bounded tail.
    remaining = Math.sign(delta) * Math.round(Math.min(height, Math.abs(remaining) + step));
    end = now + EASE_MS;
    if (frame === null) {
      lastFrame = now;
      frame = requestAnimationFrame(tick);
    }
  }

  node.addEventListener("wheel", onWheel, { passive: false });
  node.addEventListener("pointerdown", stop);
  node.addEventListener("keydown", stop);
  return {
    stop, updateHeight,
    detach() {
      stop();
      observer.disconnect();
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("pointerdown", stop);
      node.removeEventListener("keydown", stop);
    },
  };
}

/** Both Virtuoso and React call the ref with null when detaching the scroller. */
export function useChatScroller(sessionId?: string) {
  const scroller = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const wheel = useRef<ReturnType<typeof attachWheel> | null>(null);
  const scrollerRef = useCallback((node: HTMLElement | Window | null) => {
    wheel.current?.detach();
    scroller.current = node instanceof HTMLElement ? node : null;
    wheel.current = scroller.current ? attachWheel(scroller.current, contentRef.current) : null;
  }, []);
  const stopScroll = useCallback(() => wheel.current?.stop(), []);
  const totalListHeightChanged = useCallback((height: number) => wheel.current?.updateHeight(height), []);
  useLayoutEffect(stopScroll, [sessionId, stopScroll]);
  return { scroller, scrollerRef, contentRef, totalListHeightChanged, stopScroll };
}
