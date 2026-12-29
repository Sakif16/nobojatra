export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_MAX_SECONDS = 30;
const MAX_SAMPLES = VOICE_SAMPLE_RATE * VOICE_MAX_SECONDS;

/**
 * Recordings are uploaded as IMA ADPCM: four bits for each sample, a quarter of
 * the size of the WAV file the speech service is sent, and clear enough for
 * speech. There is no header. One byte is always two samples, so the size of an
 * upload is the length of the recording and nothing can claim otherwise.
 */
export const VOICE_CONTENT_TYPE = "audio/x-ima-adpcm";
export const VOICE_MAX_BYTES = MAX_SAMPLES / 2;

export type VoiceLanguage = "auto" | "bn" | "en";

// The standard IMA ADPCM tables.
const INDEX_CHANGES = [-1, -1, -1, -1, 2, 4, 6, 8];
const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060,
  1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132,
  7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

/** Follows a recording one four-bit code at a time. Both sides do the same sums. */
function createTrack() {
  let level = 0;
  let index = 0;
  return {
    get level() { return level; },
    get step() { return STEPS[index]; },
    advance(code: number) {
      const step = STEPS[index];
      const change = (step >> 3) + (code & 4 ? step : 0) + (code & 2 ? step >> 1 : 0) + (code & 1 ? step >> 2 : 0);
      level = Math.max(-32768, Math.min(32767, level + (code & 8 ? -change : change)));
      index = Math.max(0, Math.min(STEPS.length - 1, index + INDEX_CHANGES[code & 7]));
      return level;
    },
  };
}

export function encodeVoice(samples: Float32Array) {
  const count = Math.min(samples.length, MAX_SAMPLES);
  const audio = new Uint8Array(Math.ceil(count / 2));
  const track = createTrack();
  for (let position = 0; position < count; position += 1) {
    const sample = Math.max(-1, Math.min(1, samples[position]));
    const target = Math.round(sample * (sample < 0 ? 32768 : 32767));
    const { step } = track;
    let distance = Math.abs(target - track.level);
    let code = target < track.level ? 8 : 0;
    for (const [bit, size] of [[4, step], [2, step >> 1], [1, step >> 2]]) {
      if (distance >= size) {
        code |= bit;
        distance -= size;
      }
    }
    track.advance(code);
    audio[position >> 1] |= position % 2 ? code << 4 : code;
  }
  return audio;
}

/** An uploaded recording as a mono 16-bit WAV file, or null if it holds no sound. */
export function decodeVoiceToWav(audio: Uint8Array) {
  const headerBytes = 44;
  const sampleBytes = audio.length * 4;
  const wav = new ArrayBuffer(headerBytes + sampleBytes);
  const view = new DataView(wav);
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

  const track = createTrack();
  let hasSound = false;
  audio.forEach((byte, index) => {
    const first = track.advance(byte & 15);
    const second = track.advance(byte >> 4);
    view.setInt16(headerBytes + index * 4, first, true);
    view.setInt16(headerBytes + index * 4 + 2, second, true);
    hasSound ||= first !== 0 || second !== 0;
  });
  return hasSound ? wav : null;
}
