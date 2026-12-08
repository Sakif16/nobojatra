import assert from "node:assert/strict";
import test from "node:test";
import { load } from "./support/load.mjs";

const { encodeVoiceWav, isVoiceWav, VOICE_MAX_BYTES } = load("lib/assistant/voice-audio.ts");
const clip = (sample = 0.2) => encodeVoiceWav(new Float32Array(16_000).fill(sample));

test("voice uploads accept the recorder's WAV format and reject forged size and format fields", () => {
  const audio = clip();
  assert.equal(isVoiceWav(new Uint8Array(audio)), true);
  const view = new DataView(audio);
  view.setUint32(24, 44_100, true);
  assert.equal(isVoiceWav(new Uint8Array(audio)), false);
  view.setUint32(24, 16_000, true);
  view.setUint32(40, audio.byteLength * 2, true);
  assert.equal(isVoiceWav(new Uint8Array(audio)), false);
  assert.equal(encodeVoiceWav(new Float32Array(VOICE_MAX_BYTES)).byteLength, VOICE_MAX_BYTES);
});

test("Whisper transcription requires a session, validates audio, and passes the requested language", async () => {
  const previousKey = process.env.GROQ_API_KEY;
  const previousChatKey = process.env.GROQ_API_KEY_2;
  const originalFetch = globalThis.fetch;
  let session = false;
  let userId = "signed-in-user";
  const budget = [];
  const upstream = [];
  let groqStatus = 200;
  let transcript = "  গুলশান থেকে ধানমন্ডি  ";
  let detectedLanguage = "Bengali";
  let segments = [{ avg_logprob: -0.45, no_speech_prob: 0.03, compression_ratio: 1.4 }];
  let retryUnsupported = false;
  let englishRetryScore = -0.9;
  process.env.GROQ_API_KEY = "test-groq-key";
  process.env.GROQ_API_KEY_2 = "test-chat-key";
  globalThis.fetch = async (url, options) => {
    upstream.push({ url, options });
    const hint = options.body.get("language");
    const retry = retryUnsupported && hint
      ? hint === "bn"
        ? { text: "আমাকে ব্র্যাক বিশ্ববিদ্যালয় নিয়ে যাও", language: "Bengali", segments: [{ avg_logprob: -0.2 }] }
        : { text: "Take me to university", language: "English", segments: [{ avg_logprob: englishRetryScore }] }
      : { text: transcript, language: detectedLanguage, segments };
    return Response.json(retry, { status: groqStatus, headers: { "Retry-After": "8" } });
  };
  try {
    const { POST } = load("app/api/assistant/transcribe/route.ts", {
      "@/lib/auth": { auth: { api: { getSession: async () => session ? { user: { id: userId } } : null } } },
      "@/lib/provider-budget": {
        ProviderBudgetError: class extends Error {},
        spendProviderBudget: async (...args) => budget.push(args),
      },
    });
    const request = (body = clip(), language = "bn") => new Request("http://localhost/api/assistant/transcribe", {
      method: "POST", body, headers: { "Content-Type": "audio/wav", ...(language ? { "X-Voice-Language": language } : {}) },
    });

    assert.equal((await POST(request())).status, 401);
    session = true;
    assert.equal((await POST(request(new ArrayBuffer(VOICE_MAX_BYTES + 2)))).status, 413);
    assert.equal((await POST(request(new ArrayBuffer(180)))).status, 400);
    assert.equal((await POST(request(clip(), "invalid"))).status, 400);
    delete process.env.GROQ_API_KEY;
    assert.equal((await POST(request())).status, 503);
    assert.equal(upstream.length, 0);
    assert.equal(budget.length, 0);
    process.env.GROQ_API_KEY = "test-groq-key";

    const silence = await POST(request(clip(0)));
    assert.equal(silence.status, 422);
    assert.match((await silence.json()).message, /couldn’t catch that clearly.*record it again/i);
    assert.equal(upstream.length, 0);
    assert.equal(budget.length, 0);

    const response = await POST(request());
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, text: "গুলশান থেকে ধানমন্ডি" });
    const [{ url, options }] = upstream;
    assert.equal(url, "https://api.groq.com/openai/v1/audio/transcriptions");
    assert.equal(options.headers.Authorization, "Bearer test-groq-key");
    assert.equal(options.body.get("language"), "bn");
    assert.match(options.body.get("prompt"), /গুলশান.*ধানমন্ডি/);
    assert.equal(options.body.get("model"), "whisper-large-v3");
    assert.equal(options.body.get("response_format"), "verbose_json");
    assert.equal(options.body.get("file").type, "audio/wav");
    assert.deepEqual(budget[0], ["groq", 1, { required: true }]);

    transcript = "";
    assert.equal((await POST(request(clip(), "auto"))).status, 422);
    assert.equal(upstream.at(-1).options.body.get("language"), null);
    assert.equal(upstream.at(-1).options.body.get("prompt"), null);

    transcript = "مجھے براک یونیورسٹی لے جاؤ";
    const differentLanguage = await POST(request());
    assert.equal(differentLanguage.status, 422);
    assert.match((await differentLanguage.json()).message, /English and Bangla/);

    detectedLanguage = "Urdu";
    retryUnsupported = true;
    const before = upstream.length;
    const auto = await POST(request(clip(), "auto"));
    assert.equal(auto.status, 200);
    assert.equal((await auto.json()).text, "আমাকে ব্র্যাক বিশ্ববিদ্যালয় নিয়ে যাও");
    assert.deepEqual(upstream.slice(before).map(({ options }) => options.body.get("language")), [null, "bn", "en"]);
    assert.deepEqual(budget.at(-1), ["groq", 2, { required: true }]);

    detectedLanguage = "English";
    retryUnsupported = false;
    transcript = "Show me the route.";
    const beforeEnglish = upstream.length;
    const english = await POST(request(clip(), null));
    assert.equal((await english.json()).text, transcript);
    assert.deepEqual(upstream.slice(beforeEnglish).map(({ options }) => options.body.get("language")), [null]);

    groqStatus = 429;
    const limited = await POST(request());
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "8");

    userId = "another-user";
    groqStatus = 200;
    detectedLanguage = "Urdu";
    transcript = "مجھے براک یونیورسٹی لے جاؤ";
    const unsupported = await POST(request(clip(), "auto"));
    assert.equal(unsupported.status, 422);
    const body = await unsupported.json();
    assert.match(body.message, /couldn’t catch that clearly.*record it again in English or Bangla/i);
    assert.equal(body.text, undefined);

    const lowQuality = [
      { segments: [], description: "missing confidence scores" },
      { segments: [{ avg_logprob: -0.03 }, { avg_logprob: -0.95 }], description: "one unclear segment" },
      { segments: [{ avg_logprob: -0.2, no_speech_prob: 0.9 }], description: "likely no speech" },
      { segments: [{ avg_logprob: -0.1, compression_ratio: 3.5 }], description: "repetitive decode" },
      { segments: [{ avg_logprob: -0.1 }], text: "Take me to [inaudible].", description: "explicitly inaudible speech" },
    ];
    detectedLanguage = "English";
    for (const [index, sample] of lowQuality.entries()) {
      userId = `unclear-user-${index}`;
      segments = sample.segments;
      transcript = sample.text ?? "Show me a route from Dhaka to Chattogram.";
      const prior = upstream.length;
      const unclear = await POST(request(clip(), index % 2 ? "en" : "auto"));
      assert.equal(unclear.status, 422, sample.description);
      assert.deepEqual(await unclear.json(), {
        success: false,
        message: "I couldn’t catch that clearly. Could you record it again?",
      }, sample.description);
      assert.equal(upstream.length - prior, 1, sample.description);
    }

    userId = "ambiguous-language-user";
    detectedLanguage = "Urdu";
    transcript = "مجھے براک یونیورسٹی لے جاؤ";
    segments = [{ avg_logprob: -0.45 }];
    englishRetryScore = -0.24;
    retryUnsupported = true;
    const ambiguous = await POST(request(clip(), "auto"));
    assert.equal(ambiguous.status, 422);
    const ambiguousBody = await ambiguous.json();
    assert.match(ambiguousBody.message, /couldn’t catch that clearly/i);
    assert.equal(ambiguousBody.text, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previousKey;
    if (previousChatKey === undefined) delete process.env.GROQ_API_KEY_2;
    else process.env.GROQ_API_KEY_2 = previousChatKey;
  }
});
