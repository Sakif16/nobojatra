import type { CountryCode } from "@/lib/country-config";
import { AssistantStopped, type ChatInput, type ChatResult, type OllamaMessage } from "@/lib/assistant/ollama";
import { buildSystemPrompt } from "@/lib/assistant/prompt";
import type { SavedPlace } from "@/lib/assistant/places";
import { resumeTripPlan, runTool, runTripAction, TOOL_DEFINITIONS, type ToolContext, type ToolDeps } from "@/lib/assistant/tools";
import { suggestNextSteps } from "@/lib/assistant/followups";
import { ASK_QUESTION_TOOL } from "@/lib/assistant/questions";
import { resumeRouteTraffic } from "@/lib/assistant/information-tools";
import type { AssistantCard, AssistantContext, AssistantEvent, AssistantMessage, ResolvedPlace, Suggestion, TrafficRouteQuery, TripCard } from "@/lib/assistant/types";

/**
 * One user message, answered.
 *
 * Asks the model what to do, runs the tools it asks for, and hands their
 * results back, until the model replies in words or the limits below are
 * reached. Cards and progress are emitted as they happen.
 */

export const MAX_MODEL_CALLS = 4;
export const MAX_TOOL_CALLS_PER_STEP = 2;
export const TURN_DEADLINE_MS = 45_000;

export type TurnProfile = {
  country: CountryCode;
  defaultPassengers: number;
  priority: string;
  savedPlaces: SavedPlace[];
};

export type TurnUsage = { calls: number; input: number; output: number };

/** What a turn leaves behind, to be stored with the chat. */
export type TurnResult = {
  usage: TurnUsage;
  reply: string;
  cards: AssistantCard[];
  suggestions: Suggestion[];
  context: AssistantContext;
};

const MAX_REPLY_SENTENCES = 2;

/**
 * Plain text only, with extra room for answers without a route card.
 *
 * Drops reasoning blocks and stray tool-call markup (glm-5.3-flash sometimes
 * leaves fragments such as `</arg_value>` in its text), markdown emphasis,
 * headings and list bullets, then keeps a bounded number of sentences. Sentences end in
 * ".", "!", "?" or the Bangla "।".
 */
export function cleanReply(text: string, maxSentences = MAX_REPLY_SENTENCES) {
  const flat = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\/?[a-z_][a-z0-9_]*(\s[^>]*)?>/gi, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/^\s*(#+|[-*•]|\d+[.)])\s+/gm, "")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
  // A sentence ends at punctuation followed by a space, so "10.5 km" and
  // "৳289.50" stay whole.
  const sentences = flat.split(/(?<=[.!?।])\s+/).map((sentence) => sentence.trim()).filter(Boolean);
  const short = sentences.slice(0, maxSentences).join(" ") || flat;
  const maxChars = maxSentences === MAX_REPLY_SENTENCES ? 600 : 1_200;
  return short.length > maxChars ? `${short.slice(0, maxChars - 1).trimEnd()}…` : short;
}

export async function runAssistantTurn({
  history,
  context,
  profile,
  deps,
  chat,
  emit,
  trafficChoice,
  tripChoice,
  now = new Date(),
  clock = Date.now,
  signal,
}: {
  history: AssistantMessage[];
  context: AssistantContext;
  profile: TurnProfile;
  deps: ToolDeps;
  chat: (input: ChatInput) => Promise<ChatResult>;
  emit: (event: AssistantEvent) => void;
  trafficChoice?: { query: TrafficRouteQuery; role: "origin" | "destination"; place: ResolvedPlace };
  tripChoice?: { plan: Parameters<typeof resumeTripPlan>[0]; choice: Parameters<typeof resumeTripPlan>[1] };
  now?: Date;
  clock?: () => number;
  /** The user's Stop. */
  signal?: AbortSignal;
}): Promise<TurnResult> {
  const startedAt = clock();
  const state = {
    resolvedPlaces: { ...(context.resolvedPlaces ?? {}) },
    currentTrip: context.currentTrip ?? null,
  };
  const cards: AssistantCard[] = [];
  const latest = history.at(-1);
  const userMessage = latest?.role === "user" ? latest.content : "";
  let lastTrip: TripCard | null = null;
  let choiceAsked = false;
  const track = (event: AssistantEvent) => {
    if (event.type === "card") {
      cards.push(event.card);
      if (event.card.kind === "trip") lastTrip = event.card;
      if (event.card.kind === "place-choice" || event.card.kind === "question") choiceAsked = true;
    }
    emit(event);
  };
  const toolContext: ToolContext = {
    deps,
    country: profile.country,
    defaultPassengers: profile.defaultPassengers,
    priority: profile.priority,
    savedPlaces: profile.savedPlaces,
    now,
    state,
    emit: track,
    replyLanguage: /\p{Script=Bengali}/u.test(userMessage) ? "bn" : "en",
    signal,
  };

  const messages: OllamaMessage[] = [
    {
      role: "system",
      content: buildSystemPrompt({
        country: profile.country,
        now,
        defaultPassengers: profile.defaultPassengers,
        priority: profile.priority,
        savedPlaces: profile.savedPlaces,
        currentTrip: state.currentTrip,
      }),
    },
    ...history.map((message) => ({ role: message.role, content: message.content })),
  ];
  const usage: TurnUsage = { calls: 0, input: 0, output: 0 };
  if (signal?.aborted) throw new AssistantStopped();
  let reply: string | null;
  if (trafficChoice) {
    reply = await resumeRouteTraffic(trafficChoice.query, trafficChoice, toolContext);
  } else if (tripChoice) {
    reply = await resumeTripPlan(tripChoice.plan, tripChoice.choice, toolContext);
  } else {
    reply = (await runTripAction(userMessage, toolContext))?.stop?.reply ?? null;
  }
  if (signal?.aborted) throw new AssistantStopped();
  if (!reply) emit({ type: "status", text: "Thinking…" });

  while (usage.calls < MAX_MODEL_CALLS && reply === null) {
    if (signal?.aborted) throw new AssistantStopped();
    if (clock() - startedAt > TURN_DEADLINE_MS) break;

    // Reply text is shown as it is written. Text that turns out to precede a
    // tool call ("I'll check that…") was not the answer, and is withdrawn.
    let streamed = false;
    const result = await chat({
      messages,
      tools: TOOL_DEFINITIONS,
      signal,
      onDelta: (text) => {
        streamed = true;
        emit({ type: "delta", text });
      },
    });
    if (signal?.aborted) throw new AssistantStopped();
    if (streamed && result.toolCalls.length > 0) emit({ type: "reset" });
    usage.calls += 1;
    usage.input += result.usage.input;
    usage.output += result.usage.output;

    if (result.toolCalls.length === 0) {
      const comparisonShown = cards.some((card) => card.kind === "trip" && card.comparison);
      reply = cleanReply(result.content, lastTrip && !comparisonShown ? MAX_REPLY_SENTENCES : 6) || null;
      break;
    }

    // A clarification pauses the turn before any other requested tool runs.
    const question = result.toolCalls.find((call) => call.name === ASK_QUESTION_TOOL.function.name);
    const calls = question ? [question] : result.toolCalls.slice(0, MAX_TOOL_CALLS_PER_STEP);
    messages.push({
      role: "assistant",
      content: result.content,
      tool_calls: calls.map((call) => ({ id: call.id, function: { name: call.name, arguments: call.arguments ?? {} } })),
    });

    for (const call of calls) {
      if (signal?.aborted) throw new AssistantStopped();
      let outcome;
      try {
        outcome = await runTool(call, toolContext);
      } finally {
        // Keep places and any completed trip even if the next call fails or
        // the user stops before the final reply.
        emit({ type: "context", context: { resolvedPlaces: state.resolvedPlaces, currentTrip: state.currentTrip } });
      }
      if (signal?.aborted) throw new AssistantStopped();
      messages.push({ role: "tool", tool_name: call.name, content: outcome.content });
      if (outcome.stop) {
        reply = outcome.stop.reply;
        break;
      }
      // A standalone overview can answer directly from the tool. Multi-tool
      // turns still get a model reply so every requested part is addressed.
      if (outcome.standaloneReply !== undefined && usage.calls === 1 && result.toolCalls.length === 1) {
        reply = outcome.standaloneReply;
        break;
      }
    }
  }

  const finalReply = reply ?? (cards.length > 0
    ? "Here is what I found."
    : "I couldn’t complete that lookup. Try asking about one account detail, trip or location at a time.");
  // The cleaned reply replaces whatever was streamed.
  emit({ type: "reply", text: finalReply });

  const suggestions = choiceAsked ? [] : suggestNextSteps(lastTrip, history);
  if (suggestions.length > 0) emit({ type: "suggestions", items: suggestions });

  const finalContext: AssistantContext = { resolvedPlaces: state.resolvedPlaces, currentTrip: state.currentTrip };
  emit({ type: "context", context: finalContext });

  return { usage, reply: finalReply, cards, suggestions, context: finalContext };
}
