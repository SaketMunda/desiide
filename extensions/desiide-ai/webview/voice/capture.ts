import type { MicProblem } from '../../shared/voice/model.ts';
import { VOICE_SAMPLE_RATE } from '../../shared/voice/model.ts';
import { ChunkBuffer, downsample, floatTo16, level, toBase64 } from './pcm.ts';

/** ~100 ms per message: low latency for streaming transcribers, few enough messages. */
const CHUNK_SAMPLES = VOICE_SAMPLE_RATE / 10;
const BUFFER_SIZE = 2048;

export interface CaptureHandlers {
  /** One base64 chunk of 16 kHz mono PCM, in order. */
  onChunk(data: string): void;
  /** Loudness 0..1, ~20×/s, for the waveform. */
  onLevel(value: number): void;
}

export class MicError extends Error {
  constructor(
    readonly problem: MicProblem,
    message: string,
  ) {
    super(message);
  }
}

function problemOf(err: unknown): MicError {
  const name = err instanceof DOMException ? err.name : '';
  const message = err instanceof Error ? err.message : String(err);
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return new MicError('denied', message);
    case 'NotFoundError':
    case 'OverconstrainedError':
      return new MicError('no_device', message);
    case 'NotReadableError':
    case 'AbortError':
      return new MicError('busy', message);
    default:
      return new MicError('other', message);
  }
}

/**
 * The microphone, for one utterance. Audio stays in this webview until it's posted to the host
 * (which streams it to the configured transcriber); nothing is recorded or stored.
 *
 * Uses a ScriptProcessorNode: an AudioWorklet module would need loading under the webview's
 * nonce-based CSP. The node still works in every Chromium we ship (follow-up in VOX-1 notes).
 */
export class MicCapture {
  private stream: MediaStream | undefined;
  private context: AudioContext | undefined;
  private processor: ScriptProcessorNode | undefined;
  private source: MediaStreamAudioSourceNode | undefined;
  private buffer = new ChunkBuffer(CHUNK_SAMPLES);
  private stopped = false;

  constructor(private readonly handlers: CaptureHandlers) {}

  async start(): Promise<void> {
    const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!media?.getUserMedia) {
      throw new MicError('unsupported', 'This window has no microphone access.');
    }
    try {
      this.stream = await media.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      throw problemOf(err);
    }
    if (this.stopped) {
      this.release();
      return;
    }
    const context = new AudioContext();
    this.context = context;
    this.source = context.createMediaStreamSource(this.stream);
    this.processor = context.createScriptProcessor(BUFFER_SIZE, 1, 1);
    const rate = context.sampleRate;
    this.processor.onaudioprocess = (event) => {
      if (this.stopped) return;
      const input = event.inputBuffer.getChannelData(0);
      this.handlers.onLevel(level(input));
      for (const chunk of this.buffer.push(downsample(input, rate, VOICE_SAMPLE_RATE))) {
        this.handlers.onChunk(toBase64(floatTo16(chunk)));
      }
    };
    this.source.connect(this.processor);
    // A ScriptProcessor only runs while connected to the destination; it outputs silence.
    this.processor.connect(context.destination);
    if (context.state === 'suspended') await context.resume();
  }

  /** Stops the mic and flushes the last partial chunk. Idempotent. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    const rest = this.buffer.flush();
    if (rest) this.handlers.onChunk(toBase64(floatTo16(rest)));
    this.release();
  }

  private release(): void {
    if (this.processor) this.processor.onaudioprocess = null;
    this.source?.disconnect();
    this.processor?.disconnect();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    void this.context?.close().catch(() => undefined);
    this.stream = undefined;
    this.context = undefined;
  }
}
