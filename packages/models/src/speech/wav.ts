import type { AudioFormat } from '@desiide/protocol';

/** Wraps 16-bit mono PCM in a WAV header, the one container every transcription API accepts. */
export function pcmToWav(pcm: Uint8Array, format: AudioFormat): Uint8Array {
  const bytesPerSample = 2;
  const out = new Uint8Array(44 + pcm.byteLength);
  const v = new DataView(out.buffer);
  const ascii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + pcm.byteLength, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, format.channels, true);
  v.setUint32(24, format.sampleRate, true);
  v.setUint32(28, format.sampleRate * format.channels * bytesPerSample, true);
  v.setUint16(32, format.channels * bytesPerSample, true);
  v.setUint16(34, 16, true);
  ascii(36, 'data');
  v.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}

/** Concatenates chunks without keeping a growing chain of copies. */
export function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Seconds of audio in `bytes` of the format. */
export function pcmSeconds(bytes: number, format: AudioFormat): number {
  return bytes / (format.sampleRate * format.channels * 2);
}

/**
 * The vocabulary as a transcription prompt: the most specific words first, capped (Whisper-family
 * prompts are limited to ~224 tokens; past that they're truncated from the front).
 */
export function vocabularyPrompt(words: readonly string[], maxChars = 600): string {
  const seen = new Set<string>();
  const out: string[] = [];
  let length = 0;
  for (const w of words) {
    const word = w.trim();
    if (!word || seen.has(word)) continue;
    if (length + word.length + 2 > maxChars) break;
    seen.add(word);
    out.push(word);
    length += word.length + 2;
  }
  return out.join(', ');
}
