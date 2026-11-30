/**
 * Microphone samples → the wire format (16 kHz mono 16-bit PCM, base64). Pure, so it's tested
 * without a microphone. The browser captures at the device rate (usually 48 kHz); we downsample
 * by averaging each output sample's window, which is a cheap low-pass and plenty for speech.
 */

export function downsample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  if (fromRate < toRate) throw new Error(`Can't upsample ${fromRate} → ${toRate}`);
  const ratio = fromRate / toRate;
  const length = Math.floor(input.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j] ?? 0;
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
}

/** Float [-1, 1] → signed 16-bit little-endian bytes (clipped). */
export function floatTo16(input: Float32Array): Uint8Array {
  const out = new Uint8Array(input.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i] ?? 0));
    view.setInt16(i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

/** A 0..1 loudness for the waveform: RMS, gently boosted so normal speech fills the bar. */
export function level(input: Float32Array): number {
  if (input.length === 0) return 0;
  let sum = 0;
  for (const v of input) sum += v * v;
  const rms = Math.sqrt(sum / input.length);
  return Math.min(1, Math.sqrt(rms) * 1.6);
}

/**
 * Collects samples until `chunkSamples` (at the output rate) are ready, so each message carries a
 * steady ~100 ms of audio whatever buffer size the browser hands us.
 */
export class ChunkBuffer {
  private parts: Float32Array[] = [];
  private size = 0;
  constructor(private readonly chunkSamples: number) {}

  push(samples: Float32Array): Float32Array[] {
    this.parts.push(samples);
    this.size += samples.length;
    const out: Float32Array[] = [];
    while (this.size >= this.chunkSamples) out.push(this.take(this.chunkSamples));
    return out;
  }

  /** Whatever is left (on stop). */
  flush(): Float32Array | undefined {
    return this.size > 0 ? this.take(this.size) : undefined;
  }

  private take(n: number): Float32Array {
    const out = new Float32Array(n);
    let filled = 0;
    while (filled < n) {
      const head = this.parts[0];
      if (!head) break;
      const need = n - filled;
      if (head.length <= need) {
        out.set(head, filled);
        filled += head.length;
        this.parts.shift();
      } else {
        out.set(head.subarray(0, need), filled);
        this.parts[0] = head.subarray(need);
        filled += need;
      }
    }
    this.size -= n;
    return out;
  }
}
