import { auth } from "@/lib/auth";
import { isConfigured } from "@/lib/env";
import { reportFailure, withRequestLogging } from "@/lib/error-reporting";
import { budgetReachedMessage, ProviderBudgetError, spendProviderBudget } from "@/lib/provider-budget";
import { createRateLimiter } from "@/lib/rate-limit";
import { hasRecordedSound, isVoiceWav, VOICE_MAX_BYTES, VOICE_MAX_SECONDS, type VoiceLanguage } from "@/lib/assistant/voice-audio";

const GROQ_TRANSCRIPTIONS = "https://api.groq.com/openai/v1/audio/transcriptions";
const rateLimit = createRateLimiter({ windowMs: 60_000, max: 6 });
const MIN_SEGMENT_LOGPROB = -0.6;
const MAX_NO_SPEECH_PROBABILITY = 0.6;
const MAX_COMPRESSION_RATIO = 2.4;
const MIN_LANGUAGE_SCORE_GAP = 0.2;
const UNCLEAR_RECORDING = "I couldn’t catch that clearly. Could you record it again?";
type SupportedLanguage = Exclude<VoiceLanguage, "auto">;
type Transcript = { text: string; language: SupportedLanguage | null; confidence: number | null };

class GroqError extends Error {
  constructor(public status: number, public retryAfter: string | null) {
    super(`Groq returned ${status}`);
  }
}

function failure(message: string, status: number, retryAfter?: string | null) {
  const headers = retryAfter && /^\d+$/.test(retryAfter) ? { "Retry-After": retryAfter } : undefined;
  return Response.json({ success: false, message }, { status, headers });
}

async function readAudio(body: ReadableStream<Uint8Array>) {
  const data = new ArrayBuffer(VOICE_MAX_BYTES);
  const audio = new Uint8Array(data);
  const reader = body.getReader();
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return data.slice(0, size);
      if (size + chunk.value.length > audio.length) {
        await reader.cancel().catch(() => {});
        return null;
      }
      audio.set(chunk.value, size);
      size += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

function supportedLanguage(value: unknown): SupportedLanguage | null {
  const name = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (name === "bengali" || name === "bangla" || name === "bn") return "bn";
  if (name === "english" || name === "en") return "en";
  return null;
}

function matchesScript(text: string, language: SupportedLanguage) {
  const letters = text.match(/\p{Letter}/gu) ?? [];
  const allowed = language === "bn" ? /[\p{Script=Bengali}\p{Script=Latin}]/u : /\p{Script=Latin}/u;
  return letters.every((letter) => allowed.test(letter));
}

function transcriptConfidence(text: string, segments: unknown) {
  if (!/[\p{Letter}\p{Number}]/u.test(text) || /\[(?:inaudible|unintelligible|unclear|no speech|silence|music|noise)\]/i.test(text)) return null;
  if (!Array.isArray(segments) || segments.length === 0) return null;

  // A bad segment can contain a location or other detail the user needs, even
  // when the rest of the recording is clear. Use the weakest segment's score.
  let lowestScore = 0;
  for (const segment of segments) {
    const { avg_logprob, no_speech_prob, compression_ratio } = segment ?? {};
    if (typeof avg_logprob !== "number" || !Number.isFinite(avg_logprob) || avg_logprob < MIN_SEGMENT_LOGPROB) return null;
    if (typeof no_speech_prob === "number" && no_speech_prob >= MAX_NO_SPEECH_PROBABILITY) return null;
    if (typeof compression_ratio === "number" && compression_ratio > MAX_COMPRESSION_RATIO) return null;
    lowestScore = Math.min(lowestScore, avg_logprob);
  }
  return lowestScore;
}

async function transcribe(audio: Blob, key: string, language: VoiceLanguage, signal: AbortSignal): Promise<Transcript> {
  const form = new FormData();
  form.set("file", audio, "recording.wav");
  form.set("model", "whisper-large-v3");
  form.set("response_format", "verbose_json");
  if (language !== "auto") form.set("language", language);
  if (language === "bn") {
    form.set("prompt", "ঢাকার যাতায়াত, রাস্তা ও এলাকার নাম: গুলশান, ধানমন্ডি, বনানী, মিরপুর, উত্তরা।");
  }

  const response = await fetch(GROQ_TRANSCRIPTIONS, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new GroqError(response.status, response.headers.get("retry-after"));
  }

  const result = (await response.json()) as { text?: unknown; language?: unknown; segments?: unknown } | null;
  if (typeof result?.text !== "string") throw new Error("Transcription response is missing text");
  const text = result.text.trim();
  return {
    text,
    language: supportedLanguage(result.language),
    confidence: transcriptConfidence(text, result.segments),
  };
}

async function handlePost(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return failure("Sign in to use voice input.", 401);

  const key = process.env.GROQ_API_KEY?.trim();
  if (!key || !isConfigured(key)) return failure("Voice input is not set up on this server.", 503);

  const language = request.headers.get("x-voice-language") ?? "auto";
  if (language !== "auto" && language !== "bn" && language !== "en") return failure("Choose Auto, Bangla or English.", 400);
  if (!request.body || request.headers.get("content-type") !== "audio/wav") return failure("Send a WAV recording.", 415);

  const tooLong = `Keep the recording to ${VOICE_MAX_SECONDS} seconds or less.`;
  if (Number(request.headers.get("content-length")) > VOICE_MAX_BYTES) return failure(tooLong, 413);
  const audio = await readAudio(request.body).catch(() => undefined);
  if (audio === null) return failure(tooLong, 413);
  const samples = audio && new Uint8Array(audio);
  if (!samples || !isVoiceWav(samples)) return failure("The recording could not be read. Please record it again.", 400);
  if (!hasRecordedSound(samples)) return failure(UNCLEAR_RECORDING, 422);

  const limit = rateLimit(session.user.id);
  if (!limit.allowed) return failure("You're recording messages quickly. Please wait a moment.", 429, String(limit.retryAfter));
  if (request.signal.aborted) return failure("Recording cancelled.", 499);

  const recording = new Blob([samples], { type: "audio/wav" });
  const differentLanguage = "Voice input supports English and Bangla. Try recording again or choose the language you spoke.";
  const timeout = AbortSignal.timeout(20_000);
  const signal = AbortSignal.any([request.signal, timeout]);
  try {
    await spendProviderBudget("groq", 1, { required: true });
    const initial = await transcribe(recording, key, language, signal);
    if (initial.confidence === null) return failure(UNCLEAR_RECORDING, 422);
    const spokenLanguage = language === "auto" ? initial.language : language;
    if (spokenLanguage && matchesScript(initial.text, spokenLanguage)) {
      return Response.json({ success: true, text: initial.text });
    }
    if (language !== "auto") return failure(differentLanguage, 422);

    // Groq accepts one language hint. If its unrestricted guess falls outside
    // the supported pair, compare a separate, constrained decode for each.
    await spendProviderBudget("groq", 2, { required: true });
    const candidates = await Promise.all((["bn", "en"] as const).map(async (hint) => {
      const result = await transcribe(recording, key, hint, signal);
      return result.language === hint && result.confidence !== null && matchesScript(result.text, hint)
        ? { text: result.text, confidence: result.confidence }
        : null;
    }));
    const [best, next] = candidates.filter((result) => result !== null).sort((a, b) => b.confidence - a.confidence);
    if (!best || best.confidence - Math.max(initial.confidence, next?.confidence ?? -Infinity) < MIN_LANGUAGE_SCORE_GAP) {
      return failure("I couldn’t catch that clearly. Could you record it again in English or Bangla?", 422);
    }
    return Response.json({ success: true, text: best.text });
  } catch (error) {
    if (request.signal.aborted) return failure("Recording cancelled.", 499);
    if (error instanceof ProviderBudgetError) return failure(budgetReachedMessage("voice input"), 429);
    if (error instanceof GroqError && error.status === 429) return failure("Voice input is busy. Please try again shortly.", 429, error.retryAfter);
    reportFailure("assistant_voice", "groq", error);
    if (error instanceof GroqError) {
      if (error.status === 401 || error.status === 403) return failure("Voice input is not set up correctly on this server.", 503);
      if (error.status === 402) return failure("Voice input is out of credits. You can still type your message.", 503);
      return failure("The recording could not be transcribed. Please try again.", 502);
    }
    return timeout.aborted
      ? failure("Transcription took too long. Please try again.", 504)
      : failure("Voice transcription is unavailable. Please try again.", 502);
  }
}

export const POST = withRequestLogging("assistant_voice", "groq", handlePost);
