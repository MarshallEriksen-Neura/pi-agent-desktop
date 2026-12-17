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
