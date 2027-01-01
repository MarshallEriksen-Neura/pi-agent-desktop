import { useCallback, useLayoutEffect, useRef } from "react";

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
  let height = 0;
  let boost = 0;
  let precisionUntil = 0;
  // Kept as a stable boundary for prompt/session transitions. Each wheel step
  // is applied synchronously, so there is no animation queue to cancel.
  function stop() {}

  function updateHeight(total: number) {
    // Prefer the scroller's current layout height. Virtuoso may publish its
    // virtual total one render before its spacer has been committed, and using
    // that transient value for a pending animation is what used to overshoot
    // the rendered range.
    const currentTotal = Math.max(total, node.scrollHeight);
    const screens = height ? currentTotal / height : 0;
    boost = screens > 3 ? Math.min(3, 0.65 * Math.log2(screens / 3)) : 0;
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
    // Keep the jump below the transcript's 600px Virtuoso overscan. This is
    // deliberately based on layout pixels after the zoom compensation in the
    // panel, so the guarantee holds at every supported text scale.
    const step = Math.min(Math.abs(delta) * (1 + boost * weight), height * 0.5, 480);
    if (step <= Math.abs(delta)) return stop();

    event.preventDefault();
    // Apply one bounded native-layout step per wheel event. Queueing an eased
    // scroll across frames allowed Virtuoso to remeasure a row while the old
    // target was still pending, producing a blank virtual range. A single
    // clamped step preserves the long-transcript acceleration and lets
    // Virtuoso receive a normal scroll event immediately.
    const max = Math.max(0, node.scrollHeight - node.clientHeight);
    node.scrollTop = Math.min(max, Math.max(0, node.scrollTop + Math.sign(delta) * step));
  }

  node.addEventListener("wheel", onWheel, { passive: false });
  return {
    stop, updateHeight,
    detach() {
      observer.disconnect();
      node.removeEventListener("wheel", onWheel);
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
