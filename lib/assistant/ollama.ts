import "server-only";

import { toolsForRequest, trimHistory } from "@/lib/assistant/model-input";
import { budgetReachedMessage, ProviderBudgetError, spendProviderBudget } from "@/lib/provider-budget";

/**
 * The trip assistant's model calls, to Ollama Cloud's chat API.
 *
 * One call per step of the assistant's loop. Reply text streams immediately;
 * tools run once their arguments are complete. Each call is counted against
 * the daily `ollama` provider budget first.
 */

type OllamaToolCall = {
  id?: string;
  function: { name: string; arguments: Record<string, unknown> };
};

export type OllamaMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: OllamaToolCall[] }
  | { role: "tool"; content: string; tool_name: string };

export type OllamaTool = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export type ToolCall = {
  id?: string;
  name: string;
  /** null when the model sent arguments that are not a JSON object. */
  arguments: Record<string, unknown> | null;
};

export type ChatResult = {
  content: string;
  toolCalls: ToolCall[];
  usage: { input: number; output: number };
};

/** A failure the user can be told about, with the status to report it under. */
export class AssistantError extends Error {
  userMessage: string;
  status: number;

  constructor(userMessage: string, status = 503, cause?: unknown) {
    super(userMessage, { cause });
    this.name = "AssistantError";
    this.userMessage = userMessage;
    this.status = status;
  }
}

export class OllamaResponseError extends AssistantError {
  constructor(message: string, status: number, public upstreamStatus: number, public creditsExhausted = false) {
    super(message, status, new Error(`Ollama responded ${upstreamStatus}`));
  }
}

function reportsExhaustedCredits(error: unknown) {
  return typeof error === "string" && /\b(?:monthly usage limit|insufficient credits|out of (?:usage )?credits|no (?:remaining )?(?:usage )?credits|add (?:more )?(?:usage )?credits to continue)\b/i.test(error);
}

const DEFAULT_BASE_URL = "https://ollama.com/api";
const DEFAULT_MODEL = "glm-5.3-flash";
const CALL_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_TOKENS = 600;
// About 1,500 words of English. The latest messages are kept whatever their size.
const RECENT_CHAT_BYTES = 8_000;

export function getOllamaConfig(env: Record<string, string | undefined> = process.env) {
  const base = (env.OLLAMA_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");

  return {
    apiKey: env.OLLAMA_API_KEY?.trim() ?? "",
    // Accepts the base with or without its /api suffix.
    url: base.endsWith("/api") ? `${base}/chat` : `${base}/api/chat`,
    model: env.OLLAMA_CHAT_MODEL?.trim() || DEFAULT_MODEL,
    // Reasoning first costs tokens and time; off unless asked for.
    think: env.OLLAMA_THINK?.trim().toLowerCase() === "true",
  };
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      return parseJsonObject(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The model's tool calls, whatever shape they arrived in.
 *
 * glm-5.3-flash on Ollama Cloud sometimes sends `tool_calls` as a JSON string
 * rather than an array (ollama/ollama#18506), and arguments can arrive as a
 * string too. Both are accepted; anything else is dropped rather than thrown.
 */
export function parseToolCalls(raw: unknown): ToolCall[] {
  let list: unknown = raw;

  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];

  return list.flatMap((entry) => {
    const tool = parseJsonObject(entry);
    const call = parseJsonObject(tool?.function);
    const name = typeof call?.name === "string" ? call.name.trim() : "";

    const id = tool?.id;
    return name ? [{ name, arguments: parseJsonObject(call?.arguments), ...(typeof id === "string" && id ? { id } : {}) }] : [];
  });
}

export type ChatDeps = {
  fetch?: typeof fetch;
  spend?: typeof spendProviderBudget;
  env?: Record<string, string | undefined>;
};

export type ChatInput = {
  messages: OllamaMessage[];
  tools: OllamaTool[];
  onDelta?: (text: string) => void;
  signal?: AbortSignal;
};

/** The user pressed Stop: the turn ends quietly, with nothing to report. */
export class AssistantStopped extends Error {
  constructor() {
    super("Stopped by the user");
    this.name = "AssistantStopped";
  }
}

type ChatChunk = {
  message?: { content?: unknown; tool_calls?: unknown };
  prompt_eval_count?: unknown;
  eval_count?: unknown;
  error?: unknown;
};

/**
 * One model call. With `onDelta` the reply is streamed and each piece of text
 * is handed over as it arrives; tool calls and token counts come at the end
 * either way. `signal` is the user's Stop: aborting it ends the call with
 * AssistantStopped rather than an error.
 */
export async function ollamaChat(
  input: ChatInput,
  { fetch: doFetch = fetch, spend = spendProviderBudget, env = process.env }: ChatDeps = {},
): Promise<ChatResult> {
  const { messages, onDelta, signal } = input;
  const config = getOllamaConfig(env);

  if (!config.apiKey) {
    throw new AssistantError("The trip assistant is not set up on this server.", 503);
  }
  if (signal?.aborted) throw new AssistantStopped();

  try {
    await spend("ollama");
  } catch (error) {
    if (error instanceof ProviderBudgetError) {
      throw new AssistantError(budgetReachedMessage("the trip assistant"), 429, error);
    }
    throw error;
  }

  const stream = typeof onDelta === "function";
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const failed = (error: unknown): never => {
    if (signal?.aborted) throw new AssistantStopped();
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new AssistantError(
      timedOut ? "The trip assistant took too long to answer. Please try again." : "The trip assistant could not be reached. Please try again.",
      504,
      error,
    );
  };

  let response: Response;

  try {
    response = await doFetch(config.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        messages: trimHistory(messages, RECENT_CHAT_BYTES),
        tools: toolsForRequest(input),
        stream,
        think: config.think,
        options: { num_predict: MAX_OUTPUT_TOKENS, temperature: 0.2 },
      }),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
  } catch (error) {
    return failed(error);
  }

  if (!response.ok) {
    const status = response.status;
    if (status === 402 || status === 429) {
      const body: ChatChunk | null = await response.json().catch(() => null);
      if (signal?.aborted) throw new AssistantStopped();
      const creditsExhausted = status === 402 || reportsExhaustedCredits(body?.error);

      throw new OllamaResponseError(
        creditsExhausted
          ? "The trip assistant has reached its monthly AI usage limit. Please try again once credits are available."
          : "The trip assistant is busy right now. Please try again in a minute.",
        429, status, creditsExhausted,
      );
    }

    await response.body?.cancel().catch(() => {});
    if (signal?.aborted) throw new AssistantStopped();
    throw new OllamaResponseError(
      status === 401 || status === 403
        ? "The trip assistant is not set up correctly on this server."
        : "The trip assistant is unavailable right now. Please try again.",
      503, status,
    );
  }

  const unreadable = (error?: unknown) =>
    new AssistantError("The trip assistant sent an answer that could not be read. Please try again.", 502, error);

  if (!stream) {
    let body: ChatChunk;
    try {
      body = await response.json();
    } catch (error) {
      throw unreadable(error);
    }
    return {
      content: typeof body.message?.content === "string" ? body.message.content : "",
      toolCalls: parseToolCalls(body.message?.tool_calls),
      usage: { input: Number(body.prompt_eval_count) || 0, output: Number(body.eval_count) || 0 },
    };
  }

  // Newline-delimited JSON, one chunk per line; the last carries the counts.
  const reader = response.body?.getReader();
  if (!reader) throw unreadable();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  const toolCalls: ToolCall[] = [];
  const usage = { input: 0, output: 0 };

  const handle = (line: string) => {
    if (!line.trim()) return;
    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(line);
    } catch (error) {
      throw unreadable(error);
    }
    if (chunk.error) {
      throw new OllamaResponseError("The trip assistant is unavailable right now. Please try again.", 503, 500, reportsExhaustedCredits(chunk.error));
    }
    const text = chunk.message?.content;
    if (typeof text === "string" && text) {
      content += text;
      onDelta(text);
    }
    toolCalls.push(...parseToolCalls(chunk.message?.tool_calls));
    if (chunk.prompt_eval_count !== undefined) usage.input = Number(chunk.prompt_eval_count) || 0;
    if (chunk.eval_count !== undefined) usage.output = Number(chunk.eval_count) || 0;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        handle(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    handle(buffer + decoder.decode());
  } catch (error) {
    if (error instanceof AssistantError) throw error;
    return failed(error);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  return { content, toolCalls, usage };
}
