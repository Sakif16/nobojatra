import { encodeVoice, VOICE_CONTENT_TYPE, VOICE_MAX_SECONDS, VOICE_SAMPLE_RATE } from "@/lib/assistant/voice-audio";

async function decodeRecording(blob: Blob, signal: AbortSignal) {
  if (blob.size === 0) throw new Error("No audio was recorded. Please try again.");
  const context = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(await blob.arrayBuffer());
  } finally {
    await context.close().catch(() => {});
  }
  signal.throwIfAborted();

  const frames = Math.ceil(Math.min(VOICE_MAX_SECONDS, decoded.duration) * VOICE_SAMPLE_RATE);
  const offline = new OfflineAudioContext(1, Math.max(1, frames), VOICE_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  signal.throwIfAborted();
  return new Blob([encodeVoice(rendered.getChannelData(0))], { type: VOICE_CONTENT_TYPE });
}

export type VoiceRecording = { stop: () => Promise<Blob> };

export async function startVoiceRecording(signal: AbortSignal): Promise<VoiceRecording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    throw new DOMException("Microphone recording is unavailable.", "NotSupportedError");
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
  const release = () => stream.getTracks().forEach((track) => track.stop());
  try {
    signal.throwIfAborted();
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    const discard = () => {
      if (recorder.state !== "inactive") recorder.stop();
      release();
    };
    const finish = () => {
      signal.removeEventListener("abort", discard);
      release();
    };
    const captured = new Promise<Blob | null>((resolve) => {
      recorder.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data); };
      recorder.onstop = () => {
        finish();
        resolve(new Blob(chunks, { type: recorder.mimeType }));
      };
      recorder.onerror = () => {
        finish();
        resolve(null);
      };
    });
    recorder.start();
    signal.addEventListener("abort", discard, { once: true });
    return {
      async stop() {
        if (recorder.state !== "inactive") recorder.stop();
        const blob = await captured;
        signal.throwIfAborted();
        if (!blob) throw new Error("The microphone stopped recording. Please try again.");
        return decodeRecording(blob, signal);
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
