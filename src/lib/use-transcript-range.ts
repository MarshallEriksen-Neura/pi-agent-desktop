import { useEffect, useRef, useState, type RefObject } from "react";
import type { FlatIndexLocationWithAlign } from "react-virtuoso";
import type { ChatMessage } from "./pi/chat";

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

export function useTranscriptRange(
  scroller: RefObject<HTMLElement | null>, taskId: string, count: number,
) {
  const [repair, setRepair] = useState<{
    taskId: string; anchor: FlatIndexLocationWithAlign; revision: number;
  } | null>(null);
  // Virtuoso caches sizes by index. Two conversations can have identical
  // lengths and completely different rows, even when the React keys differ.
  const active = repair?.taskId === taskId ? repair : null;
  const key = JSON.stringify([taskId, active?.revision]);
  const recovering = useRef(false);

  useEffect(() => {
    recovering.current = false;
    setRepair(null);
  }, [taskId]);

  useEffect(() => {
    const node = scroller.current;
    if (!node || !count) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (node !== scroller.current) return;
        const next = uncoveredRange(node, count);
        // Allow exactly one rebuild until the viewport is covered again.
        // In particular, don't keep remounting during an initial scroll.
        if (!next) {
          recovering.current = false;
          return;
        }
        if (recovering.current) return;
        recovering.current = true;
        setRepair((prev) => ({
          taskId, anchor: next, revision: (prev?.revision ?? 0) + 1,
        }));
      }, 100);
    };
    node.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    schedule();
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      node.removeEventListener("scroll", schedule);
    };
  }, [scroller, key, count, taskId]);

  return { key, anchor: active?.anchor };
}
