"use client";

import { useId, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { InsetGroup } from "@/components/settings-ui";
import type { WeixinQuestion, WeixinQuestionReply } from "@/lib/backend/ports/weixin";
import { useT } from "@/lib/i18n";

export function WeixinPendingQuestion({ question, onReply }: {
  question: WeixinQuestion;
  onReply: (reply: WeixinQuestionReply) => Promise<void>;
}) {
  const t = useT();
  const promptId = useId();
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<"ready" | "sending" | "queued">("ready");
  const [error, setError] = useState<"stale" | "send" | "tooLong">();
  const submitting = useRef(false);

  const submit = async () => {
    const value = text.trim();
    if (!value || submitting.current) return;
    if (new TextEncoder().encode(value).length > 32 * 1024) {
      setError("tooLong");
      return;
    }
    submitting.current = true;
    setPhase("sending");
    setError(undefined);
    try {
      await onReply({ taskId: question.taskId, revision: question.revision, text: value });
      setPhase("queued");
    } catch (failure) {
      submitting.current = false;
      setPhase("ready");
      setError(failure instanceof Error && failure.message === "interactionStale" ? "stale" : "send");
    }
  };

  return (
    <InsetGroup header={t("settings.weixin.question.title")}>
      <form style={{ display: "grid", gap: 10, padding: "12px 16px" }} onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}>
        <div id={promptId} aria-live="polite" style={{
          whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 13,
          lineHeight: 1.5, color: "var(--text-primary)",
        }}>{question.prompt}</div>
        <textarea aria-label={t("settings.weixin.question.answer")} aria-describedby={promptId}
          value={text} onChange={(event) => { setText(event.target.value); setError(undefined); }}
          rows={2} maxLength={32 * 1024}
          disabled={phase !== "ready"} autoComplete="off"
          placeholder={t("settings.weixin.question.answer")}
          style={{ width: "100%", minHeight: 54, resize: "vertical", padding: "7px 10px", borderRadius: 8,
            border: "1px solid var(--separator)", background: "var(--bg-sunken)", color: "var(--text-primary)", fontSize: 14 }} />
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
          {error ? (
            <span role="alert" style={{ marginRight: "auto", color: "var(--danger)", fontSize: 12 }}>
              {t(error === "tooLong" ? "settings.weixin.reply.tooLong" : `settings.weixin.question.${error}`)}
            </span>
          ) : phase === "queued" ? (
            <span role="status" style={{ marginRight: "auto", color: "var(--text-secondary)", fontSize: 12 }}>
              {t("settings.weixin.question.queued")}
            </span>
          ) : question.feedback ? (
            <span role="status" style={{ marginRight: "auto", color: "var(--text-secondary)", fontSize: 12 }}>
              {question.feedback}
            </span>
          ) : null}
          <Button type="submit" size="sm" disabled={phase !== "ready" || !text.trim()}>
            {t("settings.weixin.question.submit")}
          </Button>
        </div>
      </form>
    </InsetGroup>
  );
}
