import "server-only";

import { setTimeout as delay } from "node:timers/promises";
import { AssistantError, AssistantStopped, parseToolCalls, type ChatDeps, type ChatInput, type ChatResult, type OllamaMessage } from "@/lib/assistant/ollama";
import { toolsForRequest, trimHistory } from "@/lib/assistant/model-input";
import { getGroqChatApiKey } from "@/lib/env";
import { budgetReachedMessage, ProviderBudgetError, spendProviderBudget } from "@/lib/provider-budget";

const CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const DEFAULT_MODEL = "qwen/qwen3.8-27b";
const MAX_RETRY_SECONDS = 10;
const RECENT_CHAT_BYTES = 2_400;

function toGroqMessages(messages: OllamaMessage[]) {
  const pendingIds: string[] = [];
  return messages.map((message, messageIndex) => {
    const { role, content } = message;
    if (role === "tool") return { role, content, tool_call_id: pendingIds.shift() };
    if (role !== "assistant" || !message.tool_calls?.length) return { role, content };

    return {
      role, content,
      tool_calls: message.tool_calls.map((call, index) => {
        // Ollama's native chat API omits IDs. Pair those calls and replies
        // in order when the current turn switches providers.
        const id = call.id ?? `call_${messageIndex}_${index}`;
        pendingIds.push(id);
        return { id, type: "function", function: { name: call.function.name, arguments: JSON.stringify(call.function.arguments) } };
      }),
    };
  });
}

type Usage = { prompt_tokens?: number; completion_tokens?: number };
type Chunk = {
  choices?: { message?: { content?: string | null; tool_calls?: unknown }; delta?: { content?: string | null; tool_calls?: ToolDelta[] } }[];
  usage?: Usage;
  x_groq?: { usage?: Usage };
  error?: unknown;
};
type ToolDelta = { index: number; id?: string; function?: { name?: string; arguments?: string } };

function usageOf(chunk: Chunk) {
  const usage = chunk.usage ?? chunk.x_groq?.usage;
  return usage && { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0 };
}

class GroqReplyError extends AssistantError {
  constructor(cause?: unknown, public toolGenerationFailed = false) {
    super("The trip assistant sent an answer that could not be read. Please try again.", 502, cause);
  }
}

function toolGenerationFailed(error: unknown) {
  if (!error || typeof error !== "object") return false;
  return ("code" in error && error.code === "tool_use_failed") || "failed_generation" in error;
}

function readToolCalls(raw: unknown) {
  const calls = parseToolCalls(raw);
  if ((Array.isArray(raw) && calls.length !== raw.length) || calls.some((call) => !call.arguments)) {
    throw new GroqReplyError(new Error("Groq returned an invalid tool call."), true);
  }
  return calls;
}

function readChunk(data: string): Chunk {
  let chunk: Chunk;
  try {
    chunk = JSON.parse(data);
  } catch {
    throw new GroqReplyError(new Error("Groq returned invalid JSON."));
  }
  if (!chunk || typeof chunk !== "object") throw new GroqReplyError();
  if (chunk.error) {
    const failed = toolGenerationFailed(chunk.error);
    throw new GroqReplyError(new Error(failed ? "Groq could not generate a tool call." : "Groq returned a response error."), failed);
  }
  return chunk;
}

async function streamReply(response: Response, onDelta: (text: string) => void): Promise<ChatResult> {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) throw new GroqReplyError();
  const calls = new Map<number, { id?: string; function: { name: string; arguments: string } }>();
  let buffer = "";
  let event: string[] = [];
  let done = false;
  let content = "";
  let usage = { input: 0, output: 0 };

  function handleLine(line: string) {
    if (line.startsWith("data:")) event.push(line.slice(5).trimStart());
    if (line.trim() || !event.length) return;
    const data = event.join("\n");
    event = [];
    if (data === "[DONE]") {
      done = true;
      return;
    }
    const chunk = readChunk(data);
    usage = usageOf(chunk) ?? usage;
    const delta = chunk.choices?.[0]?.delta;
    if (typeof delta?.content === "string" && delta.content) {
      content += delta.content;
      onDelta(delta.content);
    }
    for (const fragment of delta?.tool_calls ?? []) {
      const call = calls.get(fragment.index) ?? { function: { name: "", arguments: "" } };
      if (fragment.id) call.id = fragment.id;
      call.function.name += fragment.function?.name ?? "";
      call.function.arguments += fragment.function?.arguments ?? "";
      calls.set(fragment.index, call);
    }
  }

  try {
    while (!done) {
      const next = await reader.read();
      if (next.done) break;
      buffer += next.value;
      let newline = buffer.indexOf("\n");
      while (newline !== -1 && !done) {
        handleLine(buffer.slice(0, newline).replace(/\r$/, ""));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    if (!done) {
      handleLine(buffer.replace(/\r$/, ""));
      handleLine("");
    }
    if (!done) throw new GroqReplyError(new Error("Groq ended the response before completion."));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  const ordered = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);
  return { content, toolCalls: readToolCalls(ordered), usage };
}

export async function groqChat(
  input: ChatInput,
  { env = process.env, fetch: doFetch = fetch, spend = spendProviderBudget, onReset }: ChatDeps & { onReset?: () => void } = {},
): Promise<ChatResult> {
  const { messages, onDelta, signal } = input;
  const tools = toolsForRequest(input);
  const key = getGroqChatApiKey(env);
  if (!key) throw new AssistantError("The trip assistant is not set up on this server.");
  if (signal?.aborted) throw new AssistantStopped();

  const model = env.GROQ_CHAT_MODEL?.trim() || DEFAULT_MODEL;
  const timeout = AbortSignal.timeout(20_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const providerMessages = toGroqMessages(trimHistory(messages, RECENT_CHAT_BYTES));
  async function send(stream: boolean, temperature: number) {
    requestSignal.throwIfAborted();
    await spend("groq_chat", 1, { required: true });
    return doFetch(CHAT_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model, messages: providerMessages, tools: tools.length ? tools : undefined,
        stream, max_completion_tokens: 600, temperature,
        ...(model === DEFAULT_MODEL ? { reasoning_effort: "none" } : {}),
      }),
      redirect: "error",
      signal: requestSignal,
    });
  }

  let waitedForRateLimit = false;
  async function complete(temperature: number, emitDelta?: (text: string) => void) {
    const stream = Boolean(emitDelta);
    let response = await send(stream, temperature);
    const retryAfter = response.headers.get("retry-after");
    const retrySeconds = retryAfter !== null && /^\d+(?:\.\d+)?$/.test(retryAfter) ? Number(retryAfter) : Infinity;
    if (response.status === 429 && !waitedForRateLimit && retrySeconds <= MAX_RETRY_SECONDS) {
      // Retry only the rejected model call. Tools from earlier calls in the
      // turn are already in the message history and are never replayed here.
      waitedForRateLimit = true;
      await response.body?.cancel().catch(() => {});
      await delay(Math.ceil(retrySeconds * 1000), undefined, { signal: requestSignal });
      response = await send(stream, temperature);
    }
    if (!response.ok) {
      if (response.status === 400) {
        const body = await response.json().catch(() => null) as { error?: unknown } | null;
        if (toolGenerationFailed(body?.error)) {
          throw new GroqReplyError(new Error("Groq could not generate a tool call."), true);
        }
      }
      await response.body?.cancel().catch(() => {});
      const status = response.status;
      const message = status === 429 ? "Groq chat is busy right now. Please try again shortly."
        : status === 402 ? "Groq chat has reached its spending limit."
        : status === 401 || status === 403 ? "Groq chat is not set up correctly on this server."
        : "The trip assistant is unavailable right now. Please try again.";
      throw new AssistantError(message, status === 429 ? 429 : 503, new Error(`Groq responded ${status}`));
    }

    if (emitDelta) return streamReply(response, emitDelta);
    const chunk = readChunk(await response.text());
    const message = chunk.choices?.[0]?.message;
    if (!message) throw new GroqReplyError();
    return { content: message.content ?? "", toolCalls: readToolCalls(message.tool_calls), usage: usageOf(chunk) ?? { input: 0, output: 0 } };
  }

  let streamed = false;
  try {
    try {
      return await complete(0.2, onDelta && ((text) => {
        streamed = true;
        onDelta(text);
      }));
    } catch (error) {
      if (!(error instanceof GroqReplyError) || (!onDelta && !error.toolGenerationFailed) || requestSignal.aborted) throw error;
      if (streamed) onReset?.();
      // A complete response lets Groq regenerate the tool call without
      // exposing another partial reply. Only this model request is repeated.
      return await complete(0);
    }
  } catch (error) {
    if (signal?.aborted) throw new AssistantStopped();
    if (error instanceof ProviderBudgetError) throw new AssistantError(budgetReachedMessage("Groq chat"), 429, error);
    if (error instanceof AssistantError) throw error;
    throw new AssistantError(timeout.aborted ? "The trip assistant took too long to answer. Please try again." : "The trip assistant could not be reached. Please try again.", 504, error);
  }
}
