import assert from "node:assert/strict";
import { test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { useChatScroller } from "../src/lib/use-chat-scroller";

test("chat wheel scales with transcript height and leaves other gestures native", async (t) => {
  GlobalRegistrator.register();
  const { renderHook, cleanup } = await import("@testing-library/react");
  try {
    let now = 1000;
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.method(globalThis, "requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(++id, cb);
      return id;
    });
    t.mock.method(globalThis, "cancelAnimationFrame", (handle: number) => frames.delete(handle));
    const preference = { matches: false };
    t.mock.method(window, "matchMedia", () => preference);
    function advance(ms: number) {
      now += ms;
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(now);
    }

    const { result, rerender } = renderHook((session: string) => useChatScroller(session), { initialProps: "one" });
    const { scrollerRef, totalListHeightChanged } = result.current;
    const transcript = document.createElement("div");
    document.body.appendChild(transcript);
    transcript.style.lineHeight = "20px";
    let reads = 0;
    Object.defineProperties(transcript, {
      clientHeight: { value: 480 },
      scrollHeight: { get: () => { reads++; return 480 * 3; } },
    });
    scrollerRef(transcript);
    function dispatch(init: WheelEventInit = {}, target: HTMLElement = transcript) {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100, ...init });
      // happy-dom's WheelEvent extends UIEvent and omits the MouseEvent modifiers.
      for (const key of ["ctrlKey", "metaKey", "altKey", "shiftKey"] as const) {
        if (init[key]) Object.defineProperty(event, key, { value: true });
      }
      target.dispatchEvent(event);
      return event.defaultPrevented;
    }
    function wheel(init: WheelEventInit = {}, target: HTMLElement = transcript) {
      const before = transcript.scrollTop;
      const handled = dispatch(init, target);
      advance(200);
      const moved = transcript.scrollTop - before;
      assert.equal(handled, moved !== 0);
      return moved;
    }

    assert.equal(wheel(), 0);
    totalListHeightChanged(480 * 6);
    const medium = wheel();
    assert.ok(medium > 100);
    assert.equal(wheel({ deltaY: -100 }), -medium);
    totalListHeightChanged(480 * 120);
    assert.ok(wheel() > medium);
    assert.equal(wheel(), 360);
    assert.equal(wheel({ deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: 3 }), 240);
    assert.equal(reads, 1, "wheel events should use the cached ratio");
    for (const gesture of [
      { deltaY: 12 }, { deltaX: 70 }, { ctrlKey: true }, { metaKey: true },
      { altKey: true }, { shiftKey: true }, { cancelable: false },
      { deltaMode: WheelEvent.DOM_DELTA_PAGE, deltaY: 1 },
    ]) assert.equal(wheel(gesture), 0, JSON.stringify(gesture));

    const details = document.createElement("div");
    details.style.overflowY = "auto";
    Object.defineProperties(details, { clientHeight: { value: 100 }, scrollHeight: { value: 200 } });
    const child = document.createElement("span");
    details.appendChild(child);
    transcript.appendChild(details);
    assert.equal(wheel({}, child), 0);
    details.style.overflowY = "visible";
    assert.equal(wheel({}, child), 360);

    const start = transcript.scrollTop;
    assert.ok(dispatch());
    assert.equal(transcript.scrollTop, start);
    advance(30);
    const first = transcript.scrollTop - start;
    assert.ok(first > 0 && first < 360);
    advance(30);
    const second = transcript.scrollTop - start - first;
    assert.ok(second > 0 && second < first);
    advance(80);
    assert.equal(transcript.scrollTop, start + 360);
    assert.equal(frames.size, 0);

    const beforeBurst = transcript.scrollTop;
    for (let i = 0; i < 10; i++) dispatch();
    assert.equal(frames.size, 1);
    advance(140);
    assert.equal(transcript.scrollTop - beforeBurst, 480, "a burst leaves at most one screen pending");
    dispatch();
    advance(16);
    const turn = transcript.scrollTop;
    dispatch({ deltaY: -100 });
    advance(16);
    assert.ok(transcript.scrollTop < turn);
    advance(140);
    assert.equal(transcript.scrollTop, turn - 360);

    dispatch();
    assert.equal(dispatch({ deltaY: 9 }), false);
    assert.equal(frames.size, 0);
    advance(30);
    assert.equal(dispatch({ deltaY: 85 }), false, "preserve the rest of the trackpad gesture");
    advance(200);
    preference.matches = true;
    const position = transcript.scrollTop;
    dispatch();
    assert.equal(transcript.scrollTop, position + 360);
    assert.equal(frames.size, 0);
    preference.matches = false;
    for (const type of ["pointerdown", "keydown"]) {
      dispatch();
      transcript.dispatchEvent(new Event(type));
      assert.equal(frames.size, 0);
    }
    dispatch();
    rerender("two");
    assert.equal(frames.size, 0);
    dispatch();
    totalListHeightChanged(480);
    assert.equal(frames.size, 0);
    assert.equal(dispatch(), false);
    totalListHeightChanged(480 * 120);
    dispatch();
    scrollerRef(null);
    assert.equal(frames.size, 0);
    assert.equal(wheel(), 0);
    assert.equal(result.current.scroller.current, null);
  } finally {
    cleanup();
    await GlobalRegistrator.unregister();
  }
});
