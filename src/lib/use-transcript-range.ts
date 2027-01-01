import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { FlatIndexLocationWithAlign, VirtuosoHandle } from "react-virtuoso";
import type { ChatMessage } from "./pi/chat";
import { transcriptRowKey } from "./pi/session-transcript";

// Virtuoso uses a strict comparison. Share it with the edge button so a
// fractional row measurement cannot leave a down arrow at the physical end.
export const CHAT_END_THRESHOLD = 2;

// Seed the unmeasured part of a restored conversation using the reading
// column's approximate line length and the collapsed tool card height.
// Virtuoso replaces each estimate with the real row height when mounted.
export function estimateMessageHeight(message: ChatMessage, scale: number) {
  if (message.role === "user") return Math.round(64 * scale);
  const thought = message.thinking ? 64 + 19 * Math.ceil(message.thinking.length / 78) : 0;
  const reply = message.text ? 32 + 21 * Math.ceil(message.text.length / 72) : 0;
  const tools = (message.tools?.length ?? 0) * 68;
  return Math.round(Math.max(48, Math.min(6000, thought + reply + tools)) * scale);
}

// Compare actual row boxes with the viewport. The virtual scroll height alone
// cannot distinguish a real message from padding reserved for unmounted rows.
export function uncoveredRange(node: HTMLElement, count: number): FlatIndexLocationWithAlign | null {
  if (!count || !node.clientHeight) return null;
  const rows = node.querySelectorAll<HTMLElement>("[data-chat-row]");
  if (!rows.length) {
    const travel = node.scrollHeight - node.clientHeight;
    if (travel <= 0) return null;
    const fraction = Math.max(0, Math.min(1, node.scrollTop / travel));
    return { index: Math.round((count - 1) * fraction), align: "center" };
  }
  const view = node.getBoundingClientRect();
  const first = rows[0];
  const last = rows[rows.length - 1];
  const start = Number(first.dataset.chatRow);
  const end = Number(last.dataset.chatRow);
  const bottom = last.getBoundingClientRect().bottom;
  if (end < count - 1 && bottom < view.bottom - 2) {
    // Keep any visible portion of the last row above its missing neighbor.
    return { index: end + 1, align: "start", offset: Math.min(0, view.top - bottom) };
  }
  const top = first.getBoundingClientRect().top;
  if (start > 0 && top > view.top + 2) {
    return { index: start - 1, align: "end", offset: Math.max(0, view.bottom - top) };
  }
  return null;
}

type ListHandle = Pick<VirtuosoHandle, "scrollTo" | "scrollBy" | "scrollToIndex">;
type Anchor = { id: string; inset: number };

function readAnchor(node: HTMLElement): Anchor | null {
  const view = node.getBoundingClientRect();
  for (const row of node.querySelectorAll<HTMLElement>("[data-chat-key]")) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > view.top && rect.top < view.bottom) {
      return { id: row.dataset.chatKey!, inset: view.top - rect.top };
    }
  }
  return null;
}

// A smaller scrollTop can also be a browser clamp or Virtuoso compensating
// for collapsed content. Detach only for a navigation gesture or a top seek.
export function watchTranscript(node: HTMLElement, list: ListHandle) {
  let following = true;
  let navigating = false;
  let dragging = false;
  let lastTop = node.scrollTop;
  let anchor: Anchor | null = null;
  let messages: ChatMessage[] = [];
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let repaired = false;

  function atEnd() {
    return node.scrollHeight - node.clientHeight - node.scrollTop < CHAT_END_THRESHOLD;
  }

  function checkCoverage() {
    timer = undefined;
    navigating = false;
    if (!messages.length || !node.clientHeight) return;
    // A late markdown/footer resize can move the end after the last reported
    // virtual height. Check the actual physical boundary once after settling.
    if (following && !atEnd() && !repaired) {
      repaired = true;
      list.scrollTo({ top: node.scrollHeight });
      return;
    }
    const missing = uncoveredRange(node, messages.length);
    if (!missing) {
      repaired = false;
      return;
    }
    if (repaired) return;
    // Seek once through the existing list. Remounting would throw away all
    // measurements as well as expansion state, and replay entrance animations.
    repaired = true;
    list.scrollToIndex(following ? { index: "LAST", align: "end" } : missing);
  }

  function scheduleCheck() {
    // Token-by-token measurements must not postpone coverage checks forever.
    if (timer === undefined) timer = setTimeout(checkCoverage, 100);
  }

  function onScroll() {
    const top = node.scrollTop;
    if (atEnd()) {
      following = true;
      anchor = null;
    } else if (top < lastTop && (navigating || dragging)) {
      following = false;
    }
    lastTop = top;
    if (!following) anchor = readAnchor(node);
    clearTimeout(timer);
    timer = undefined;
    scheduleCheck();
  }

  function onInput(event: Event) {
    // Clicking an expandable tool or selecting text is not a scrollbar drag.
    if (event.type === "pointerdown") {
      if (event.target !== node) return;
      dragging = true;
    }
    if (event instanceof KeyboardEvent && !["ArrowUp", "PageUp", "Home", " "].includes(event.key)) return;
    if (event instanceof WheelEvent && (!event.deltaY || event.ctrlKey || event.metaKey)) return;
    navigating = !(event instanceof WheelEvent) || event.deltaY < 0;
    repaired = false;
    clearTimeout(timer);
    timer = undefined;
    scheduleCheck();
  }

  function endDrag() {
    dragging = false;
  }

  function align() {
    frame = undefined;
    if (!node.clientHeight || !messages.length) return;
    // A wheel/drag can synchronously change the offset before the browser
    // dispatches scroll. Never undo that input in a pending measurement frame.
    if (node.scrollTop !== lastTop) onScroll();
    if (following) {
      // Observe the physical end, including the measured footer. Avoid
      // scrollToIndex retries that can reclaim the viewport after user input.
      if (!atEnd()) {
        list.scrollTo({ top: node.scrollHeight });
        lastTop = node.scrollTop;
      }
    } else if (anchor) {
      const { id, inset } = anchor;
      const row = Array.from(node.querySelectorAll<HTMLElement>("[data-chat-key]"))
        .find((item) => item.dataset.chatKey === id);
      if (row) {
        const delta = row.getBoundingClientRect().top - node.getBoundingClientRect().top + inset;
        if (Math.abs(delta) > 1) list.scrollBy({ top: delta });
      }
    }
    scheduleCheck();
  }

  function measured() {
    if (frame === undefined) frame = requestAnimationFrame(align);
  }

  const observer = new ResizeObserver(measured);
  observer.observe(node);
  for (const el of node.querySelectorAll("[data-chat-list], [data-chat-footer]")) observer.observe(el);
  node.addEventListener("scroll", onScroll, { passive: true });
  node.addEventListener("wheel", onInput, { passive: true });
  node.addEventListener("touchmove", onInput, { passive: true });
  node.addEventListener("pointerdown", onInput);
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", endDrag);
  window.addEventListener("blur", endDrag);
  node.addEventListener("keydown", onInput);

  function seek(end: boolean) {
    following = end;
    navigating = false;
    dragging = false;
    lastTop = node.scrollTop;
    anchor = null;
    repaired = false;
    if (end) measured();
    else list.scrollTo({ top: 0 });
  }

  return {
    seek,
    measured,
    update(next: ChatMessage[], submitted: boolean) {
      const previous = messages;
      messages = next;
      if (submitted || !previous.length) {
        seek(true);
        return;
      }
      // A cache/authority replacement may insert history above the viewport.
      // Restore by logical identity, not by the previous array position.
      if (!following && anchor && previous !== next && (previous.length !== next.length ||
          previous[0] !== next[0])) {
        const { id, inset } = anchor;
        const at = previous.findIndex((message) => transcriptRowKey(message) === id);
        if (at >= 0 && (!next[at] || transcriptRowKey(next[at]) !== id)) {
          const index = next.findIndex((message) => transcriptRowKey(message) === id);
          if (index >= 0) list.scrollToIndex({ index, align: "start", offset: inset });
          else anchor = null;
        }
      }
      if (previous.length !== next.length) measured();
    },
    detach() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      observer.disconnect();
      node.removeEventListener("scroll", onScroll);
      node.removeEventListener("wheel", onInput);
      node.removeEventListener("touchmove", onInput);
      node.removeEventListener("pointerdown", onInput);
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
      window.removeEventListener("blur", endDrag);
      node.removeEventListener("keydown", onInput);
    },
  };
}

export function useTranscriptRange(
  scroller: RefObject<HTMLElement | null>, list: RefObject<VirtuosoHandle | null>,
  taskId: string, messages: ChatMessage[], submittedRevision: number,
) {
  const controller = useRef<ReturnType<typeof watchTranscript> | null>(null);
  const revision = useRef(submittedRevision);
  useEffect(() => {
    const node = scroller.current;
    const handle = list.current;
    if (!node || !handle) return;
    const active = watchTranscript(node, handle);
    controller.current = active;
    return () => {
      active.detach();
      controller.current = null;
    };
  }, [scroller, list, taskId]);
  useEffect(() => {
    controller.current?.update(messages, revision.current !== submittedRevision);
    revision.current = submittedRevision;
  }, [taskId, messages, submittedRevision]);

  const seek = useCallback((end: boolean) => controller.current?.seek(end), []);
  const measured = useCallback(() => controller.current?.measured(), []);
  return { seek, measured };
}
