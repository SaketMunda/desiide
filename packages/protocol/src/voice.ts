import * as z from 'zod';
import { Id, SecretRef } from './common.ts';
import { ModelLocality } from './models.ts';

/**
 * Voice (ADR-024, VOX-1). Audio is captured by a desiide-ai webview, streamed by the extension to
 * the orchestrator, transcribed by the `transcribe` role's speech model, and polished by a chat
 * model (`polish` role, else `cheap`). Audio never goes anywhere else and is never persisted.
 */

export const SpeechProvider = z.enum(['openai-compatible', 'deepgram']);
export type SpeechProvider = z.infer<typeof SpeechProvider>;

/** `transcribe` = speech to text (VOX-1); `speak` = text to speech (VOX-2). */
export const SpeechKind = z.enum(['transcribe', 'speak']);
export type SpeechKind = z.infer<typeof SpeechKind>;

/** One entry of `desiide.speechModels[]`. Like `ModelConfig`, keys are `secret:` refs only. */
export const SpeechModelConfig = z.strictObject({
  id: Id,
  kind: SpeechKind,
  provider: SpeechProvider,
  model: z.string().min(1).max(200),
  /**
   * Required for `openai-compatible` (no implicit endpoint). Deepgram defaults to its own API,
   * which the user chose by picking the provider.
   */
  baseUrl: z.url().optional(),
  apiKey: SecretRef.optional(),
  /** Overrides the inferred locality (loopback → local, else cloud), as for chat models. */
  locality: ModelLocality.optional(),
});
export type SpeechModelConfig = z.infer<typeof SpeechModelConfig>;

/** BCP-47-ish language tag, e.g. `en`, `en-IN`, `hi`. Absent = let the provider detect. */
export const LanguageTag = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'expected a language tag like en or en-IN');

export const VoiceConfig = z.strictObject({
  language: LanguageTag.optional(),
  /** The user's own words (names, jargon) the transcriber and polish should get right. */
  vocabulary: z.array(z.string().min(1).max(64)).max(500).default([]),
  /** Run the polish pass (off = the raw transcript). */
  polish: z.boolean().default(true),
  /** After this, the raw transcript is used and the UI says so quietly. */
  polishTimeoutMs: z.int().min(200).max(10_000).default(1_500),
  /** Send the task as soon as the polished text lands. */
  sendOnRelease: z.boolean().default(false),
  /** `hold` = push-to-talk; `toggle` = tap to start, tap to stop. */
  mode: z.enum(['hold', 'toggle']).default('hold'),
});
export type VoiceConfig = z.infer<typeof VoiceConfig>;

/** 16-bit little-endian mono PCM is the only wire format: every provider accepts it. */
export const AudioFormat = z.strictObject({
  encoding: z.literal('pcm_s16le'),
  sampleRate: z.int().min(8_000).max(48_000),
  channels: z.literal(1),
});
export type AudioFormat = z.infer<typeof AudioFormat>;

/**
 * Names that help the transcriber and polish get code words right. Names only: file paths, symbol
 * names, the user's vocabulary. Never file contents.
 */
export const VoiceVocabulary = z.strictObject({
  files: z.array(z.string().min(1).max(512)).max(200).default([]),
  symbols: z.array(z.string().min(1).max(128)).max(300).default([]),
});
export type VoiceVocabulary = z.infer<typeof VoiceVocabulary>;

/** Base64 PCM; ~250 ms of 16 kHz audio is 8 KB raw. Capped so one message stays small. */
export const AudioChunk = z
  .string()
  .max(256_000)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'expected base64');

/** A session can't run longer than this; the orchestrator stops it (cost + memory bound). */
export const MAX_VOICE_SECONDS = 300;

export const VoiceResult = z.object({
  /** What the transcriber heard. */
  raw: z.string(),
  /** What goes into the Prompt Box: polished, or `raw` when polish was off / failed / slow. */
  text: z.string(),
  polished: z.boolean(),
  /** Why `polished` is false when polish was on (`timeout`, `error`, `no_model`, `empty`). */
  polishSkipped: z.enum(['off', 'timeout', 'error', 'no_model', 'empty']).optional(),
  timings: z.object({
    /** Stop → final transcript. */
    transcribeMs: z.int().nonnegative(),
    polishMs: z.int().nonnegative().optional(),
    /** Stop → result. */
    totalMs: z.int().nonnegative(),
  }),
  models: z.object({ transcribe: Id, polish: Id.optional() }),
});
export type VoiceResult = z.infer<typeof VoiceResult>;

/** Live transcript while the person talks (streaming providers only). */
export const VoicePartial = z.object({
  sessionId: Id,
  text: z.string(),
});
export type VoicePartial = z.infer<typeof VoicePartial>;
