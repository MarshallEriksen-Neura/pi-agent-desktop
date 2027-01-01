import assert from "node:assert/strict";
import { test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { useChatScroller } from "../src/lib/use-chat-scroller";

test("chat wheel keeps dynamic acceleration bounded to the current transcript", async () => {
  GlobalRegistrator.register();
  const { renderHook, cleanup } = await import("@testing-library/react");
  try {
    const { result, rerender } = renderHook((session: string) => useChatScroller(session), {
      initialProps: "one",
    });
    const transcript = document.createElement("div");
    document.body.appendChild(transcript);
    Object.defineProperties(transcript, {
      clientHeight: { value: 480 },
      scrollHeight: { value: 480 * 6, configurable: true },
    });
    result.current.scrollerRef(transcript);
    result.current.totalListHeightChanged(480 * 6);

    const dispatch = (deltaY: number) => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
      transcript.dispatchEvent(event);
      return event;
    };

    const first = dispatch(100);
    assert.equal(first.defaultPrevented, true);
    assert.ok(transcript.scrollTop > 100 && transcript.scrollTop <= 360);

    // Fine trackpad input stays native and is not folded into the accelerated
    // mouse-wheel path.
    const fine = dispatch(12);
    assert.equal(fine.defaultPrevented, false);

    transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight;
    dispatch(100);
    assert.equal(transcript.scrollTop, transcript.scrollHeight - transcript.clientHeight);

    rerender("two");
    result.current.scrollerRef(null);
    assert.equal(result.current.scroller.current, null);
    transcript.remove();
  } finally {
    cleanup();
    await GlobalRegistrator.unregister();
  }
});
