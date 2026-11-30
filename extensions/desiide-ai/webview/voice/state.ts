import type { MicProblem } from '../../shared/voice/model.ts';

/**
 * Dictation in the Prompt Box as a pure state machine (VOX-1). One utterance at a time:
 * idle → starting (asking for the mic) → listening → finishing (transcribe + polish) → idle.
 * Hold-to-talk: a press shorter than TAP_MS turns into tap-to-toggle, like Wispr Flow, so a quick
 * tap starts hands-free dictation and the next press ends it.
 */

export const TAP_MS = 350;

export type VoiceState =
  | { kind: 'idle' }
  | { kind: 'starting'; sessionId: string; startedAt: number; held: boolean }
  | {
      kind: 'listening';
      sessionId: string;
      startedAt: number;
      held: boolean;
      partial: string;
      level: number;
    }
  | { kind: 'finishing'; sessionId: string; partial: string }
  | { kind: 'error'; message: string; hint?: string; action?: 'setup' | 'retry' };

export type VoiceEvent =
  /** `held`: started by the hotkey/button press that may be released to stop (hold mode). */
  | { type: 'begin'; sessionId: string; now: number; held: boolean }
  | { type: 'mic_ready'; sessionId: string }
  | { type: 'mic_failed'; problem: MicProblem }
  | { type: 'level'; value: number }
  | { type: 'partial'; sessionId: string; text: string }
  /** The press ended (key up / pointer up). */
  | { type: 'release'; now: number }
  /** Explicit stop (second tap, the stop button). */
  | { type: 'stop' }
  | { type: 'result'; sessionId: string }
  | {
      type: 'error';
      sessionId?: string | undefined;
      message: string;
      hint?: string | undefined;
      action?: 'setup' | 'retry' | undefined;
    }
  | { type: 'cancel' }
  | { type: 'dismiss' };

/** What the caller must do after a transition (side effects stay out of the reducer). */
export type VoiceEffect = 'none' | 'finish' | 'abort';

export const MIC_MESSAGES: Record<MicProblem, { message: string; hint?: string }> = {
  denied: {
    message: "Desiide can't hear you: microphone access is off.",
    hint: 'On macOS: System Settings → Privacy & Security → Microphone → turn on Desiide.',
  },
  no_device: {
    message: 'No microphone found.',
    hint: 'Plug one in, or pick an input in your system sound settings.',
  },
  busy: {
    message: 'Your microphone is busy in another app.',
    hint: 'Close the other app, then try again.',
  },
  unsupported: {
    message: 'Voice needs the Desiide app.',
    hint: "In stock VS Code the extension can't reach the microphone yet.",
  },
  other: { message: "The microphone didn't start.", hint: 'Try again in a moment.' },
};

const sessionOf = (s: VoiceState): string | undefined =>
  s.kind === 'starting' || s.kind === 'listening' || s.kind === 'finishing'
    ? s.sessionId
    : undefined;

export function voiceReducer(
  state: VoiceState,
  event: VoiceEvent,
): { state: VoiceState; effect: VoiceEffect } {
  const same = (id: string) => sessionOf(state) === id;
  switch (event.type) {
    case 'begin':
      if (state.kind === 'starting' || state.kind === 'listening' || state.kind === 'finishing')
        return { state, effect: 'none' };
      return {
        state: {
          kind: 'starting',
          sessionId: event.sessionId,
          startedAt: event.now,
          held: event.held,
        },
        effect: 'none',
      };
    case 'mic_ready':
      if (state.kind !== 'starting' || !same(event.sessionId)) return { state, effect: 'none' };
      return { state: { ...state, kind: 'listening', partial: '', level: 0 }, effect: 'none' };
    case 'mic_failed': {
      const m = MIC_MESSAGES[event.problem];
      return {
        state: { kind: 'error', ...m, action: 'retry' },
        effect: sessionOf(state) ? 'abort' : 'none',
      };
    }
    case 'level':
      return state.kind === 'listening'
        ? { state: { ...state, level: event.value }, effect: 'none' }
        : { state, effect: 'none' };
    case 'partial':
      if ((state.kind === 'listening' || state.kind === 'finishing') && same(event.sessionId)) {
        return { state: { ...state, partial: event.text }, effect: 'none' };
      }
      return { state, effect: 'none' };
    case 'release': {
      if (state.kind !== 'listening' && state.kind !== 'starting') return { state, effect: 'none' };
      if (!state.held) return { state, effect: 'none' };
      // A quick tap: keep listening, hands-free, until the next press.
      if (event.now - state.startedAt < TAP_MS)
        return { state: { ...state, held: false }, effect: 'none' };
      return finish(state);
    }
    case 'stop':
      if (state.kind !== 'listening' && state.kind !== 'starting') return { state, effect: 'none' };
      return finish(state);
    case 'result':
      return same(event.sessionId)
        ? { state: { kind: 'idle' }, effect: 'none' }
        : { state, effect: 'none' };
    case 'error':
      if (event.sessionId !== undefined && sessionOf(state) !== undefined && !same(event.sessionId))
        return { state, effect: 'none' };
      return {
        state: {
          kind: 'error',
          message: event.message,
          ...(event.hint ? { hint: event.hint } : {}),
          ...(event.action ? { action: event.action } : {}),
        },
        effect: state.kind === 'starting' || state.kind === 'listening' ? 'abort' : 'none',
      };
    case 'cancel':
      return { state: { kind: 'idle' }, effect: sessionOf(state) ? 'abort' : 'none' };
    case 'dismiss':
      return state.kind === 'error'
        ? { state: { kind: 'idle' }, effect: 'none' }
        : { state, effect: 'none' };
  }
}

function finish(state: Extract<VoiceState, { kind: 'starting' | 'listening' }>): {
  state: VoiceState;
  effect: VoiceEffect;
} {
  return {
    state: {
      kind: 'finishing',
      sessionId: state.sessionId,
      partial: state.kind === 'listening' ? state.partial : '',
    },
    effect: 'finish',
  };
}

/** Inserts dictated text at the caret (or over the selection), with spaces where words meet. */
export function insertDictation(
  text: string,
  selection: { start: number; end: number },
  dictated: string,
): { text: string; caret: number } {
  const before = text.slice(0, selection.start);
  const after = text.slice(selection.end);
  const d = dictated.trim();
  if (!d) return { text, caret: selection.end };
  const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const trail = after.length > 0 && !/^\s/.test(after) ? ' ' : '';
  const next = `${before}${lead}${d}${trail}${after}`;
  return { text: next, caret: before.length + lead.length + d.length };
}

/** A second hotkey event sooner than this after the last one is the OS key repeat (still held). */
export const REPEAT_GAP_MS = 600;
/** Once repeats flow (~every 30–90 ms), their stopping for this long means the key was released. */
export const RELEASE_GAP_MS = 250;

/**
 * Tells a held hotkey from a new press. VS Code runs the dictate command on every key repeat, and
 * when the editor has focus the panel never sees the key-up. So: repeats mean "still holding",
 * and the repeats stopping means "released".
 */
export class HotkeyTracker {
  private last: number | undefined;
  private repeating = false;

  /** `toggle` = a fresh press; `repeat` = the key is still held down. */
  press(now: number, listening: boolean): 'toggle' | 'repeat' {
    if (listening && this.last !== undefined && now - this.last < REPEAT_GAP_MS) {
      this.last = now;
      this.repeating = true;
      return 'repeat';
    }
    this.last = now;
    this.repeating = false;
    return 'toggle';
  }

  /** When to treat the key as released if no further repeat arrives (only while repeating). */
  releaseAt(): number | undefined {
    return this.repeating && this.last !== undefined ? this.last + RELEASE_GAP_MS : undefined;
  }

  reset(): void {
    this.last = undefined;
    this.repeating = false;
  }
}
