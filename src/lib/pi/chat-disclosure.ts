import { useMemo } from "react";

/** Row components can unmount when scrolled off screen. Only remember changes
 * for the active conversation, without copying UI state into Pi's transcript. */
export function useChatDisclosure(taskId: string) {
  return useMemo(() => ({
    thoughts: new Map<string, { open: boolean; streaming: boolean }>(),
    tools: new Set<string>(),
  }), [taskId]);
}

export type ChatDisclosure = ReturnType<typeof useChatDisclosure>;
