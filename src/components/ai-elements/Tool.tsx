"use client";

import type { ReactNode } from "react";
import { CheckCircle2, ChevronDown, Clock3, Wrench, XCircle } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@appica/ui-react/collapsible";
import type { ChatToolCall } from "@/lib/pi/chat";

export function Tool({
  tool,
  trailing,
  children,
  defaultOpen = false,
  onOpenChange,
}: {
  tool: ChatToolCall;
  trailing?: ReactNode;
  children?: ReactNode;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <Collapsible defaultOpen={defaultOpen} onOpenChange={onOpenChange} className="ai-elements-tool">
      <ToolHeader tool={tool} trailing={trailing} />
      <CollapsibleContent className="ai-elements-tool-content">{children}</CollapsibleContent>
    </Collapsible>
  );
}

export function ToolHeader({
  tool,
  onClick,
  active = false,
  trailing,
}: {
  tool: ChatToolCall;
  onClick?: () => void;
  active?: boolean;
  trailing?: ReactNode;
}) {
  const status = tool.status === "running" ? "Running" : tool.status === "error" ? "Error" : "Completed";
  const icon = tool.status === "running" ? <Clock3 className="ai-elements-tool-status-running" size={14} /> :
    tool.status === "error" ? <XCircle size={14} /> : <CheckCircle2 size={14} />;
  return (
    <CollapsibleTrigger
      className={`ai-elements-tool-header ${active ? "is-active" : ""}`}
      onClick={onClick}
      onPointerDown={(event) => {
        if (onClick) event.stopPropagation();
      }}
    >
      <span className="ai-elements-tool-title"><Wrench size={14} />{tool.name}</span>
      <span className={`ai-elements-tool-badge status-${tool.status}`}>{icon}{status}</span>
      {trailing}
      <ChevronDown size={14} className="ai-elements-tool-chevron" />
    </CollapsibleTrigger>
  );
}
