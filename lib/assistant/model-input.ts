import type { ChatInput, OllamaMessage } from "@/lib/assistant/ollama";

/**
 * What a model is sent for one step, kept as small as the request allows:
 * every tool and old message sent is read by the model before it answers.
 */

const SINGLE_TASK_TOOLS = [
  { name: "plan_trip", pattern: /^(?:(?:please )?plan (?:a )?trip from |(?:show|find) (?:a |the )?route from )[^.!?;]+\s+to\s+[^.!?;]+[.!?]?$/i },
  { name: "get_weather", pattern: /^(?:(?:what(?:'s| is) (?:the )?)?weather (?:in|at|for) [\p{L}\p{M}\d ,’'\-]+[.?]?|[\p{Script=Bengali}\s]+আবহাও(?:য়|য়)া(?: এখন কেমন)?[?।]?)$/iu },
  { name: "get_traffic", pattern: /^(?:how(?:'s|s| is) (?:the )?|show (?:the )?)traffic from [^.!?;]+\s+to\s+[^.!?;]+[.!?]?$/i },
];


/** Drops the oldest chat text once there is more than `maxBytes` of it. */
export function trimHistory(messages: OllamaMessage[], maxBytes: number) {
  const first = messages[0]?.role === "system" ? 1 : 0;
  const firstToolCall = messages.findIndex((message) => message.role === "assistant" && message.tool_calls?.length);
  const end = firstToolCall === -1 ? messages.length : firstToolCall;
  // Keep the latest request, clarification and answer together. The system
  // context and the current turn's tool calls and results are always retained.
  let start = end;
  let bytes = 0;
  for (let index = end - 1; index >= first; index--) {
    const size = Buffer.byteLength(messages[index].content);
    if (end - index > 3 && bytes + size > maxBytes) break;
    bytes += size;
    start = index;
  }
  if (start > first && messages[start]?.role === "assistant") start++;
  return [...messages.slice(0, first), ...messages.slice(start)];
}

/** The tools a request could need: one for a plain single request, otherwise all of them. */
export function toolsForRequest({ messages, tools }: ChatInput) {
  const latest = messages.at(-1);
  if (latest?.role !== "user") return tools;
  const request = latest.content.trim();
  // Restrict only common single-task requests. Unclear, compound, and
  // follow-up requests still get the full tool list.
  if (/\b(?:and|then|also|compare|after that|save|confirm|book)\b|(?:এবং|এছাড়াও|তারপর|সাথে|সঙ্গে)/iu.test(request)) return tools;
  const tool = SINGLE_TASK_TOOLS.find(({ pattern }) => pattern.test(request))?.name;
  if (tool === "plan_trip" && /\b(?:weather|traffic|cheapest|fastest|shortest|most comfortable)\b/i.test(request)) return tools;
  if (!tool || !tools.some(({ function: definition }) => definition.name === tool)) return tools;
  return tools.filter(({ function: definition }) => definition.name === tool || definition.name === "ask_question");
}
