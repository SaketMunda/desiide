import type { AudioFormat, SpeechModelConfig, SpeechProvider } from '@desiide/protocol';
import type { FetchLike, ModelLogger } from '../http.ts';

/** What a transcriber needs to open a session (ADR-024, VOX-1). */
export interface TranscribeOptions {
  format: AudioFormat;
  /** BCP-47 tag; absent = the provider detects it. */
  language?: string;
  /** Words to get right (names only): fed to the provider's prompt / keyterm hint where supported. */
  vocabulary: readonly string[];
  /** Live text so far (streaming providers only). Must not throw. */
  onPartial?(text: string): void;
}

/**
 * One utterance. Audio is pushed in order while the person talks; `finish` returns the final
 * transcript. Implementations keep audio in memory only and drop it once finished or aborted.
 */
export interface TranscribeSession {
  push(pcm: Uint8Array): void;
  /** Resolves with the transcript; rejects with a redacted `ModelError`. */
  finish(signal: AbortSignal): Promise<string>;
  /** Drop everything; any pending `finish` rejects with `cancelled`. Idempotent. */
  abort(): void;
}

export interface Transcriber {
  readonly id: string;
  readonly provider: SpeechProvider;
  readonly model: string;
  /** True when partial transcripts arrive while the person talks. */
  readonly streaming: boolean;
  /** Opening never throws: connection or key failures surface from `finish`. */
  open(options: TranscribeOptions): TranscribeSession;
}

/** The minimal WebSocket surface the streaming adapters use (injectable for tests). */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: string | ArrayBufferLike | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: 'open' | 'close' | 'error' | 'message',
    listener: (event: { data?: unknown; code?: number; reason?: string }) => void,
  ): void;
}

export type WebSocketFactory = (url: string, protocols: string[]) => WebSocketLike;

export interface SpeechProviderContext {
  config: SpeechModelConfig;
  apiKey(signal?: AbortSignal): Promise<string | undefined>;
  secrets(): string[];
  fetch?: FetchLike;
  webSocket?: WebSocketFactory;
  logger?: ModelLogger;
}

export const WS_OPEN = 1;
