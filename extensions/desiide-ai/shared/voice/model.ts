import { AudioChunk, Id, VoiceResult } from '@desiide/protocol';
import * as z from 'zod';
import { PromptChip } from '../prompt.ts';

/**
 * Voice messages between the panel webview and the host (VOX-1, ADR-024). The webview owns the
 * microphone (patched in the app: only desiide-ai webviews may use it) and streams PCM; the host
 * forwards to the orchestrator and turns the result into Prompt Box text + chips.
 */

export const VOICE_SAMPLE_RATE = 16_000;

/** Why the microphone couldn't start, mapped to a kind message in the panel. */
export const MicProblem = z.enum(['denied', 'no_device', 'unsupported', 'busy', 'other']);
export type MicProblem = z.infer<typeof MicProblem>;

/** What the panel needs to show the mic: whether voice is set up and how it behaves. */
export const VoiceSetup = z.object({
  /** A `transcribe` model is configured. */
  ready: z.boolean(),
  mode: z.enum(['hold', 'toggle']),
  sendOnRelease: z.boolean(),
  /** The hotkey's label for hints, e.g. "⌥Space". */
  hotkey: z.string().max(40),
  /** True when the transcriber streams partial text while you talk. */
  streaming: z.boolean(),
});
export type VoiceSetup = z.infer<typeof VoiceSetup>;

export const VoiceToHost = [
  z.strictObject({ type: z.literal('voice.start'), sessionId: Id }),
  z.strictObject({
    type: z.literal('voice.audio'),
    sessionId: Id,
    seq: z.int().nonnegative(),
    data: AudioChunk,
  }),
  z.strictObject({ type: z.literal('voice.stop'), sessionId: Id }),
  z.strictObject({ type: z.literal('voice.cancel'), sessionId: Id }),
  z.strictObject({
    type: z.literal('voice.micProblem'),
    problem: MicProblem,
    detail: z.string().max(300).optional(),
  }),
] as const;

export const VoiceToWebview = [
  z.object({ type: z.literal('voice.setup'), setup: VoiceSetup }),
  /** The hotkey was pressed: start listening (or stop, if already listening). */
  z.object({ type: z.literal('voice.hotkey') }),
  z.object({ type: z.literal('voice.partial'), sessionId: Id, text: z.string() }),
  z.object({
    type: z.literal('voice.result'),
    sessionId: Id,
    result: VoiceResult,
    /** Files the person named, as chips (only files that exist). */
    chips: z.array(PromptChip).max(20),
    /** `result.text` with the chip mentions (`@path`) taken out. */
    text: z.string(),
  }),
  z.object({
    type: z.literal('voice.error'),
    sessionId: Id.optional(),
    message: z.string().max(500),
    hint: z.string().max(300).optional(),
    /** `setup` = no speech model → "Set up voice". */
    action: z.enum(['setup', 'retry']).optional(),
  }),
] as const;
