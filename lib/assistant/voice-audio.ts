export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_MAX_SECONDS = 30;
const WAV_HEADER_BYTES = 44;
export const VOICE_MAX_BYTES = WAV_HEADER_BYTES + VOICE_SAMPLE_RATE * VOICE_MAX_SECONDS * 2;

export type VoiceLanguage = "auto" | "bn" | "en";

// Fixed header for mono 16-bit PCM. The server checks the same format so a
// short, compressed upload cannot consume more audio time than the app allows.
function wavHeader(view: DataView, sampleBytes: number) {
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, 36 + sampleBytes, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, VOICE_SAMPLE_RATE, true);
  view.setUint32(28, VOICE_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, sampleBytes, true);
}

export function encodeVoiceWav(samples: Float32Array) {
  const size = Math.min(samples.length, VOICE_MAX_SECONDS * VOICE_SAMPLE_RATE);
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + size * 2);
  const view = new DataView(buffer);
  wavHeader(view, size * 2);
  for (let index = 0; index < size; index++) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(WAV_HEADER_BYTES + index * 2, sample * (sample < 0 ? 32768 : 32767), true);
  }
  return buffer;
}

export function isVoiceWav(audio: Uint8Array) {
  if (audio.length <= WAV_HEADER_BYTES || audio.length > VOICE_MAX_BYTES || audio.length % 2 !== 0) return false;
  const header = new Uint8Array(WAV_HEADER_BYTES);
  wavHeader(new DataView(header.buffer), audio.length - WAV_HEADER_BYTES);
  return header.every((byte, index) => byte === audio[index]);
}

/** Check a validated PCM recording for digital silence, excluding the WAV header. */
export function hasRecordedSound(audio: Uint8Array) {
  return audio.subarray(WAV_HEADER_BYTES).some((byte) => byte !== 0);
}
