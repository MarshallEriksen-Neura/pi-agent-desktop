import assert from "node:assert/strict";
import { test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { chatThumbHeight, useChatScroller } from "../src/lib/use-chat-scroller";
import { estimateMessageHeight, uncoveredRange, watchTranscript } from "../src/lib/use-transcript-range";

test("thumb grows with loaded message count, independently of virtual estimates", () => {
  const heights = [16, 64, 211, 500, 1000].map(chatThumbHeight);
  assert.ok(heights.every((height, i) => i === 0 || height > heights[i - 1]));
});

test("the initial range distinguishes short tool rows from multi-screen replies", () => {
  const tool = {
    id: "1", role: "assistant" as const, text: "", thinking: "", streaming: false,
    tools: [{ id: "cmd", name: "bash", status: "done" as const }],
  };
  const long = { ...tool, thinking: "line of reasoning\n".repeat(300) };
  assert.ok(estimateMessageHeight(long, 1) > 10 * estimateMessageHeight(tool, 1));
  assert.ok(estimateMessageHeight(long, 1.25) > estimateMessageHeight(long, 1));
  assert.ok(estimateMessageHeight({ ...tool, tools: [] }, 1) > 0);
});

test("chat wheel accelerates in both directions and stops at the live boundaries", async () => {
  GlobalRegistrator.register();
  const { renderHook, cleanup } = await import("@testing-library/react");
  try {
    const { result } = renderHook(useChatScroller);
    const transcript = document.createElement("div");
    document.body.appendChild(transcript);
    let screens = 2;
    Object.defineProperties(transcript, {
      clientHeight: { value: 600 },
      scrollHeight: { get: () => 600 * screens },
    });
    result.current.scrollerRef(transcript);
    const dispatch = (deltaY: number, target = transcript) => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    assert.equal(dispatch(100), false);
    screens = 6;
    assert.ok(dispatch(100));
    const medium = transcript.scrollTop;
    assert.ok(medium > 100);
    assert.ok(dispatch(-100));
    assert.equal(transcript.scrollTop, 0);
    screens = 150;
    assert.ok(dispatch(100));
    assert.ok(transcript.scrollTop > medium && transcript.scrollTop <= 480);
    transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight - 10;
    assert.ok(dispatch(100));
    assert.equal(transcript.scrollTop, transcript.scrollHeight - transcript.clientHeight);
    transcript.scrollTop = 10;
    assert.ok(dispatch(-100));
    assert.equal(transcript.scrollTop, 0);

    const child = document.createElement("div");
    child.style.overflowY = "auto";
    Object.defineProperties(child, { clientHeight: { value: 50 }, scrollHeight: { value: 200 } });
    transcript.appendChild(child);
    assert.equal(dispatch(100, child), false);
    assert.equal(dispatch(12), false);
    assert.equal(dispatch(100), false, "trackpad momentum stays native");
    result.current.scrollerRef(null);
    assert.equal(result.current.scroller.current, null);
    assert.equal(dispatch(100), false);
  } finally {
    cleanup();
    await GlobalRegistrator.unregister();
  }
});

test("a partially empty viewport recovers the missing neighbor without skipping the visible tools", async () => {
  GlobalRegistrator.register();
  try {
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, { clientHeight: { value: 540 }, scrollHeight: { value: 54000 } });
    scroller.getBoundingClientRect = () => new DOMRect(0, 110, 980, 540);
    const row = document.createElement("div");
    row.dataset.chatRow = "204";
    row.getBoundingClientRect = () => new DOMRect(0, 40, 980, 230);
    scroller.appendChild(row);
    assert.deepEqual(uncoveredRange(scroller, 211), { index: 205, align: "start", offset: -160 });
    assert.equal(uncoveredRange(scroller, 205), null, "the actual last message may end above the fold");
    row.getBoundingClientRect = () => new DOMRect(0, -250, 980, 230);
    assert.deepEqual(uncoveredRange(scroller, 211), { index: 205, align: "start", offset: 0 });
    row.getBoundingClientRect = () => new DOMRect(0, 420, 980, 360);
    assert.deepEqual(uncoveredRange(scroller, 211), { index: 203, align: "end", offset: 230 });
    row.getBoundingClientRect = () => new DOMRect(0, 10, 980, 1600);
    assert.equal(uncoveredRange(scroller, 211), null);
    row.remove();
    scroller.scrollTop = 26730;
    assert.deepEqual(uncoveredRange(scroller, 211), { index: 105, align: "center" });
    assert.equal(uncoveredRange(scroller, 0), null);
  } finally {
    await GlobalRegistrator.unregister();
  }
});

test("streaming follows the physical end until user input, then preserves the reading anchor", async (t) => {
  GlobalRegistrator.register();
  try {
    const frames = new Map<number, FrameRequestCallback>();
    let serial = 0;
    t.mock.method(globalThis, "requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(++serial, cb);
      return serial;
    });
    t.mock.method(globalThis, "cancelAnimationFrame", (id: number) => frames.delete(id));
    const paint = () => {
      const batch = [...frames.values()];
      frames.clear();
      for (const callback of batch) callback(0);
    };
    const node = document.createElement("div");
    let height = 2000;
    Object.defineProperties(node, {
      clientHeight: { value: 500 },
      scrollHeight: { get: () => height },
    });
    node.getBoundingClientRect = () => new DOMRect(0, 100, 600, 500);
    const row = document.createElement("div");
    row.dataset.chatKey = "history";
    row.dataset.chatRow = "1";
    let rowOffset = 810;
    row.getBoundingClientRect = () => new DOMRect(0, 100 + rowOffset - node.scrollTop, 600, 950);
    node.appendChild(row);
    const seeks: unknown[] = [];
    const controller = watchTranscript(node, {
      scrollTo({ top }) { node.scrollTop = Math.min(height - 500, top ?? 0); },
      scrollBy({ top }) { node.scrollTop += top ?? 0; },
      scrollToIndex(location) { seeks.push(location); },
    });
    const rows = ["start", "history", "tail"].map((id) => ({
      id, role: "assistant" as const, text: id, thinking: "", tools: [], streaming: id === "tail",
    }));
    controller.update(rows, false);
    paint();
    assert.equal(node.scrollTop, 1500);
    height += 350;
    controller.measured();
    controller.measured();
    assert.equal(frames.size, 1, "measurements are coalesced");
    paint();
    assert.equal(node.scrollTop, 1850);
    height += 2;
    controller.measured();
    paint();
    assert.equal(node.scrollTop, 1852, "the exact threshold still shows a down arrow until we reach the end");

    controller.measured();
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    node.scrollTop = 900;
    paint();
    assert.equal(node.scrollTop, 900, "pending measurements cannot cancel a gesture");
    height += 500;
    controller.update(rows.map((m) => ({ ...m, text: m.text + " token" })), false);
    controller.measured();
    paint();
    assert.equal(node.scrollTop, 900, "streaming below the anchor must not pull history down");
    rowOffset += 60;
    controller.measured();
    paint();
    assert.equal(node.scrollTop, 960, "an expanding row above the viewport preserves the inset");
    node.dispatchEvent(new Event("scroll"));

    const restored = [{ ...rows[0], id: "older" }, ...rows];
    controller.update(restored, false);
    assert.deepEqual(seeks, [{ index: 2, align: "start", offset: 90 }]);
    controller.update(restored, true);
    paint();
    assert.equal(node.scrollTop, height - 500, "only an explicit send reattaches from history");
    node.scrollTop = 960;
    node.dispatchEvent(new Event("scroll"));
    controller.measured();
    paint();
    assert.equal(node.scrollTop, height - 500, "late resize compensation cannot undo a submit");
    // The browser clamps the offset as a long thought collapses, then a
    // Markdown paragraph is committed before the same scroll event arrives.
    height -= 1100;
    node.scrollTop = height - 500;
    height += 16;
    node.dispatchEvent(new Event("scroll"));
    controller.measured();
    paint();
    assert.equal(node.scrollTop, height - 500, "a delayed shrink is not an instruction to read history");
    node.scrollTop = 0;
    node.dispatchEvent(new Event("scroll"));
    controller.measured();
    paint();
    assert.equal(node.scrollTop, height - 500, "a collapse down to one screen cannot disable the next reply");
    for (const event of [
      new KeyboardEvent("keydown", { key: "PageUp" }),
      new Event("touchmove"),
      new Event("pointerdown"),
    ]) {
      node.dispatchEvent(event);
      node.scrollTop -= 200;
      const paused = node.scrollTop;
      node.dispatchEvent(new Event("scroll"));
      controller.measured();
      paint();
      assert.equal(node.scrollTop, paused, event.type);
      controller.seek(true);
      paint();
      assert.equal(node.scrollTop, height - 500);
    }
    controller.seek(false);
    paint();
    assert.equal(node.scrollTop, 0);
    controller.seek(true);
    paint();
    assert.equal(node.scrollTop, height - 500);
    controller.measured();
    controller.detach();
    assert.equal(frames.size, 0, "a switched task cannot scroll its replacement");
  } finally {
    await GlobalRegistrator.unregister();
  }
});
