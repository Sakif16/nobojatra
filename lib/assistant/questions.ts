import type { OllamaTool } from "@/lib/assistant/ollama";
import type { ToolContext, ToolOutcome } from "@/lib/assistant/tools";

const MAX_OPTIONS = 4;
const MAX_OPTION_CHARS = 300;
const MAX_QUESTION_CHARS = 240;

export const ASK_QUESTION_TOOL: OllamaTool = {
  type: "function",
  function: {
    name: "ask_question",
    description: "Ask one necessary question with two to four useful, clickable answers and wait for the user. Use for a missing choice that affects the answer, such as which saved place, departure time, trip, or travel priority they mean.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", maxLength: MAX_QUESTION_CHARS },
        options: {
          type: "array",
          items: { type: "string", maxLength: MAX_OPTION_CHARS },
          minItems: 2,
          maxItems: MAX_OPTIONS,
          description: "Short, distinct answers that can be sent exactly as shown. Use the user's language. They can type a different answer, so omit an Other option.",
        },
      },
      required: ["question", "options"],
    },
  },
};

function inlineText(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : "";
}

export function askQuestion(
  context: Pick<ToolContext, "emit">,
  rawQuestion: unknown,
  rawOptions: unknown,
  details: object = {},
): ToolOutcome | null {
  const question = inlineText(rawQuestion, MAX_QUESTION_CHARS);
  if (!question || !Array.isArray(rawOptions)) return null;

  const options: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawOptions) {
    const option = inlineText(raw, MAX_OPTION_CHARS);
    const key = option.toLowerCase();
    if (!option || seen.has(key)) continue;
    seen.add(key);
    options.push(option);
    if (options.length >= MAX_OPTIONS) break;
  }
  if (options.length < 2) return null;

  context.emit({ type: "card", card: { kind: "question", question, options } });
  return { content: JSON.stringify({ status: "needs_user_choice", ...details }), stop: { reply: question } };
}
