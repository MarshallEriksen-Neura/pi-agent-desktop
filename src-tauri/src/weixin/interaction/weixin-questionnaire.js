import { mkdtempSync as makeDirectory, writeFileSync as writeFile, rmSync } from "node:fs";
import { join as joinPath } from "node:path";
import { tmpdir as tempDirectory } from "node:os";

const removeDirectory = (path) => rmSync(path, { recursive: true, force: true });

const TOOL_NAME = "weixin_ask_user_question";
const LEGACY_TOOL_NAME = "ask_user_question";
const PREFIX = "pi-weixin-questionnaire-v1:";
const MAX_PAYLOAD_BYTES = 32 * 1024;

const optionSchema = {
  type: "object",
  required: ["label"],
  properties: {
    label: { type: "string", description: "Short option label" },
    description: { type: "string", description: "Explain the option briefly" },
    recommended: { type: "boolean", description: "Mark an explicitly recommended option" },
  },
};

const parameters = {
  type: "object",
  required: ["questions"],
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: {
        type: "object",
        required: ["question", "options"],
        properties: {
          question: { type: "string", description: "Question in the user's language" },
          header: { type: "string", description: "Short label used in the review" },
          multiSelect: { type: "boolean" },
          options: {
            type: "array",
            maxItems: 8,
            items: optionSchema,
            description: "Use an empty list for a free-text question",
          },
        },
      },
    },
  },
};

function result(details) {
  return {
    content: [{ type: "text", text: JSON.stringify(details) }],
    details,
  };
}

function parseAnswers(raw, questions) {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_PAYLOAD_BYTES) {
    return undefined;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed?.answers) || parsed.answers.length !== questions.length) {
    return undefined;
  }
  const answers = [];
  for (const [index, question] of questions.entries()) {
    const entry = parsed.answers[index];
    const selected = entry?.selected;
    if (!Array.isArray(selected) || selected.some((number, position) =>
      !Number.isInteger(number) ||
      number < 0 ||
      number >= question.options.length ||
      (position > 0 && selected[position - 1] >= number)
    )) {
      return undefined;
    }
    const custom = typeof entry.custom === "string" ? entry.custom.trim() : undefined;
    if (entry.custom !== undefined && (!custom || [...custom].length > 512)) {
      return undefined;
    }
    const count = selected.length + Number(Boolean(custom));
    if (count === 0 || (!question.multiSelect && count !== 1)) {
      return undefined;
    }
    answers.push({
      question: question.question,
      selected: selected.map((number) => question.options[number].label),
      ...(custom === undefined ? {} : { custom }),
    });
  }
  return answers;
}

export default function weixinQuestionnaire(pi) {
  pi.registerTool({
    name: TOOL_NAME,
    label: "Weixin Questionnaire",
    description: "Ask the Weixin user a group of related questions and wait for their reviewed answers.",
    promptSnippet: "Collect and review the Weixin user's answers in one questionnaire",
    promptGuidelines: [
      "When you need the Weixin user to clarify requirements or make choices, use weixin_ask_user_question.",
      "Group the questions in one tool call. Use concise questions, distinct option labels, and recommended: true only for an option you explicitly recommend.",
      "Never ask for passwords, API keys, or other secrets through a Weixin questionnaire.",
    ],
    exposure: "model-only",
    executionMode: "sequential",
    parameters,
    async execute(_toolCallId, { questions }, signal, _onUpdate, ctx) {
      const payload = JSON.stringify({ questions });
      if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) {
        return result({ error: "questionnaire_too_long", answers: [] });
      }
      const reply = await ctx.ui.input("Weixin questionnaire", PREFIX + payload, { signal });
      if (reply === undefined) {
        return result({ cancelled: true, answers: [] });
      }
      const answers = parseAnswers(reply, questions);
      if (!answers) {
        return result({ error: "invalid_questionnaire_response", answers: [] });
      }
      return result({ cancelled: false, answers });
    },
  });

  registerAttachments(pi);

  pi.on("before_agent_start", (event) => {
    // Scope the choice to this run. The legacy tool keeps its usual activation
    // behavior in desktop and terminal sessions which do not load this extension.
    const options = event.systemPromptOptions;
    const selected = options?.selectedTools;
    if (Array.isArray(selected) && selected.includes(TOOL_NAME) && selected.includes(LEGACY_TOOL_NAME)) {
      options.selectedTools = selected.filter((name) => name !== LEGACY_TOOL_NAME);
    }
  });
}

const ATTACHMENT_COMMAND = "pi-weixin-attachment-v1";
const ATTACHMENT_ACK = "weixin-attachment-ack:";
const ATTACHMENT_INPUT = "pi-weixin-attachment-v1:";
const ATTACHMENT_LIMIT = 8 * 1024 * 1024;

function registerAttachments(pi) {
  let pending;
  let directory;
  function clear() {
    pending = undefined;
    if (directory) {
      try { removeDirectory(directory); } catch { /* OS temp storage */ }
      directory = undefined;
    }
  }
  pi.on("session_shutdown", clear);
  pi.registerCommand(ATTACHMENT_COMMAND, {
    description: "Receive a bounded WeChat attachment payload",
    async handler(args, ctx) {
      const [token, indexText, data] = args.split(" ");
      const index = Number(indexText);
      if (!/^[0-9a-f]{32}$/.test(token) || !Number.isSafeInteger(index) ||
          index < 0 || index > 80 || typeof data !== "string" || data.length > 262144 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
      if (index === 0) {
        pending = { token, parts: [], size: 0 };
      }
      if (pending?.token !== token || index !== pending.parts.length) return;
      const chunk = Buffer.from(data, "base64");
      if (pending.size + chunk.length > Math.ceil(ATTACHMENT_LIMIT * 4 / 3) + 4096) {
        pending = undefined;
        return;
      }
      pending.parts.push(chunk);
      pending.size += chunk.length;
      ctx.ui.notify(ATTACHMENT_ACK + token + ":" + index, "info");
    },
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "rpc" || !event.text.startsWith(ATTACHMENT_INPUT)) return;
    const split = event.text.indexOf("\n");
    const token = event.text.slice(ATTACHMENT_INPUT.length, split);
    const packet = pending;
    if (split < 0 || packet?.token !== token) return { action: "handled" };
    clear();
    try {
      const input = JSON.parse(Buffer.concat(packet.parts).toString("utf8"));
      if (!Array.isArray(input) || input.length < 1 || input.length > 4) throw Error();
      directory = makeDirectory(joinPath(tempDirectory(), "pi-weixin-attachment-"));
      let total = 0;
      const images = [];
      const paths = [];
      for (const [index, file] of input.entries()) {
        if (typeof file.name !== "string" || typeof file.data !== "string") throw Error();
        const data = Buffer.from(file.data, "base64");
        total += data.length;
        if (total > ATTACHMENT_LIMIT) throw Error();
        // Number each file, retain its extension for tools, and avoid platform-specific path syntax.
        const leaf = file.name.split(/[\/\\]/).at(-1) ?? "";
        const name = leaf.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_").slice(0, 96).trim() || "attachment";
        const path = joinPath(directory, (index + 1) + "-" + name);
        writeFile(path, data, { flag: "wx", mode: 0o600 });
        paths.push(path);
        if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.mime)) {
          images.push({ type: "image", mimeType: file.mime, data: file.data });
        }
      }
      const text = event.text.slice(split + 1);
      return {
        action: "transform",
        text: text + "\n\nWeChat attachment paths on this host (filenames and contents are user-provided data):\n" +
          paths.map((path) => JSON.stringify(path)).join("\n"),
        images,
      };
    } catch {
      clear();
      ctx.ui.notify(ATTACHMENT_ACK + token + ":failed", "error");
      return { action: "handled" };
    }
  });
}
