import "server-only";

import { getGroqChatApiKey, isConfigured } from "@/lib/env";
import { groqChat } from "@/lib/assistant/groq";
import { AssistantStopped, getOllamaConfig, OllamaResponseError, ollamaChat, type ChatDeps, type ChatInput } from "@/lib/assistant/ollama";

const CREDIT_RECHECK_MS = 60_000;
let exhausted: { apiKey: string; url: string; until: number } | undefined;

async function ollamaBalanceIsEmpty(config: ReturnType<typeof getOllamaConfig>, doFetch: typeof fetch, signal?: AbortSignal) {
  if (!config.url.startsWith("https://ollama.com/")) return false;
  const timeout = AbortSignal.timeout(4_000);
  try {
    const response = await doFetch("https://ollama.com/api/balance", {
      headers: { Authorization: `Bearer ${config.apiKey}` },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const balance = await response.json() as { included?: { balance_usd?: number }; purchased?: { balance_usd?: number } } | null;
    return balance?.included?.balance_usd === 0 && balance.purchased?.balance_usd === 0;
  } catch {
    return false;
  }
}

/** One provider decision per turn. Tool results can continue with Groq if Ollama runs out mid-turn. */
export function createAssistantChat({ onReset, ...deps }: ChatDeps & { onReset?: () => void } = {}) {
  const env = deps.env ?? process.env;
  const config = getOllamaConfig(env);
  const groqAvailable = Boolean(getGroqChatApiKey(env));
  const knownEmpty = exhausted?.apiKey === config.apiKey && exhausted.url === config.url && exhausted.until > Date.now();
  let provider: "ollama" | "groq" = groqAvailable && (!isConfigured(env.OLLAMA_API_KEY) || knownEmpty) ? "groq" : "ollama";

  return {
    get provider() { return provider; },
    async chat(input: ChatInput) {
      if (provider === "groq") return groqChat(input, { ...deps, onReset });

      let streamed = false;
      const { onDelta, signal } = input;
      try {
        return await ollamaChat({ ...input, onDelta: onDelta && ((text) => {
          streamed = true;
          onDelta(text);
        }) }, deps);
      } catch (error) {
        if (signal?.aborted) throw new AssistantStopped();
        if (!groqAvailable || !(error instanceof OllamaResponseError)) throw error;
        // A generic 429 or upstream failure can have another cause. Verify
        // the balance before changing providers for those errors.
        const checkBalance = error.upstreamStatus === 429 || error.upstreamStatus >= 500;
        const empty = error.creditsExhausted || (checkBalance && await ollamaBalanceIsEmpty(config, deps.fetch ?? fetch, signal));
        if (signal?.aborted) throw new AssistantStopped();
        if (!empty) throw error;
        exhausted = { apiKey: config.apiKey, url: config.url, until: Date.now() + CREDIT_RECHECK_MS };
        provider = "groq";
        if (streamed) onReset?.();
        return groqChat(input, { ...deps, onReset });
      }
    },
  };
}
