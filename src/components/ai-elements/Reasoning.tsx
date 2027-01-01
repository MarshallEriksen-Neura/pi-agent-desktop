"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ChevronDown, Clock3 } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@appica/ui-react/collapsible";
import { Spinner } from "@appica/ui-react/spinner";

type ReasoningContextValue = {
  isStreaming: boolean;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  duration?: number;
};
type ReasoningChangeDetails = Parameters<NonNullable<ComponentProps<typeof Collapsible>["onOpenChange"]>>[1];

const ReasoningContext = createContext<ReasoningContextValue | null>(null);

export function useReasoning() {
  const context = useContext(ReasoningContext);
  if (!context) throw new Error("useReasoning must be used inside Reasoning");
  return context;
}

export function Reasoning({
  isStreaming = false,
  open,
  defaultOpen = true,
  onOpenChange,
  duration,
  children,
  ...props
}: ComponentProps<typeof Collapsible> & {
  isStreaming?: boolean;
  duration?: number;
  children?: ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const startedAt = useRef<number | null>(isStreaming ? Date.now() : null);
  const [measuredDuration, setMeasuredDuration] = useState<number>();
  const isOpen = open ?? uncontrolledOpen;

  useEffect(() => {
    if (isStreaming) {
      // A virtual remount must honor the reader's saved disclosure choice.
      if (startedAt.current === null) {
        startedAt.current = Date.now();
        setUncontrolledOpen(true);
      }
      return;
    }
    if (startedAt.current !== null) {
      setMeasuredDuration(Math.max(0, Math.round((Date.now() - startedAt.current) / 1000)));
      startedAt.current = null;
      setUncontrolledOpen(false);
    }
  }, [isStreaming]);

  const setIsOpen = useCallback(
    (next: boolean) => {
      if (open === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next, {} as ReasoningChangeDetails);
    },
    [onOpenChange, open],
  );

  const context = useMemo(
    () => ({
      isStreaming,
      isOpen,
      setIsOpen,
      duration: duration ?? measuredDuration,
    }),
    [duration, isOpen, isStreaming, measuredDuration, setIsOpen],
  );

  return (
    <ReasoningContext.Provider value={context}>
      <Collapsible
        {...props}
        open={isOpen}
        onOpenChange={setIsOpen}
        className={`ai-elements-reasoning ${props.className ?? ""}`}
      >
        {children}
      </Collapsible>
    </ReasoningContext.Provider>
  );
}

export function ReasoningTrigger({
  getThinkingMessage,
  ...props
}: ComponentProps<typeof CollapsibleTrigger> & {
  getThinkingMessage?: (isStreaming: boolean, duration?: number) => ReactNode;
}) {
  const { isStreaming, isOpen, duration } = useReasoning();
  const label = getThinkingMessage?.(isStreaming, duration) ??
    (isStreaming ? "Thinking" : duration ? `Thought for ${duration}s` : "Thought");
  return (
    <CollapsibleTrigger {...props} className={`ai-elements-reasoning-trigger ${props.className ?? ""}`}>
      {isStreaming ? <Spinner style={{ width: 13, height: 13 }} /> : <Clock3 size={13} />}
      <span>{label}</span>
      <ChevronDown size={14} className={`ai-elements-chevron ${isOpen ? "is-open" : ""}`} />
    </CollapsibleTrigger>
  );
}

export function ReasoningContent(props: ComponentProps<typeof CollapsibleContent>) {
  return <CollapsibleContent {...props} className={`ai-elements-reasoning-content ${props.className ?? ""}`} />;
}
