import { useCallback, useEffect, useReducer, useRef } from 'preact/hooks';
import type { VoiceResult } from '@desiide/protocol';
import type { ExtensionToWebview, PromptChip } from '../../shared/messages.ts';
import type { VoiceSetup } from '../../shared/voice/model.ts';
import { post, useBridge } from '../bridge.ts';
import { MicCapture, MicError } from './capture.ts';
import {
  HotkeyTracker,
  voiceReducer,
  type VoiceEffect,
  type VoiceEvent,
  type VoiceState,
} from './state.ts';

export interface VoiceLanded {
  text: string;
  chips: PromptChip[];
  result: VoiceResult;
}

const NOT_SET_UP: VoiceSetup = {
  ready: false,
  mode: 'hold',
  sendOnRelease: false,
  hotkey: '⌥Space',
  streaming: false,
};

function newSessionId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `v${Date.now()}${Math.random().toString(36).slice(2)}`;
}

/**
 * Dictation for the Prompt Box: the mic, the state machine, and the host messages. `onLanded` gets
 * the polished text and the chips of files the person named.
 */
export function useVoice(onLanded: (landed: VoiceLanded, setup: VoiceSetup) => void) {
  const setupRef = useRef<VoiceSetup>(NOT_SET_UP);
  const capture = useRef<MicCapture | undefined>(undefined);
  const seq = useRef(0);
  const stateRef = useRef<VoiceState>({ kind: 'idle' });
  const hotkey = useRef(new HotkeyTracker());
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onLandedRef = useRef(onLanded);
  onLandedRef.current = onLanded;

  const [state, setState] = useReducer((_: VoiceState, next: VoiceState) => next, {
    kind: 'idle',
  } as VoiceState);
  const [setup, setSetup] = useReducer((_: VoiceSetup, next: VoiceSetup) => next, NOT_SET_UP);

  const run = useCallback((event: VoiceEvent): VoiceEffect => {
    const before = stateRef.current;
    const { state: next, effect } = voiceReducer(before, event);
    stateRef.current = next;
    setState(next);
    const sessionId =
      before.kind === 'starting' || before.kind === 'listening' || before.kind === 'finishing'
        ? before.sessionId
        : undefined;
    if (effect === 'finish' && sessionId) {
      capture.current?.stop(); // flushes the last chunk before stop
      capture.current = undefined;
      post({ type: 'voice.stop', sessionId });
    } else if (effect === 'abort' && sessionId) {
      capture.current?.stop();
      capture.current = undefined;
      post({ type: 'voice.cancel', sessionId });
    }
    return effect;
  }, []);

  const start = useCallback(
    (held: boolean) => {
      if (!setupRef.current.ready) {
        run({
          type: 'error',
          message: "Voice isn't set up yet.",
          hint: 'Pick a speech-to-text model in Settings → Voice.',
          action: 'setup',
        });
        return;
      }
      const sessionId = newSessionId();
      if (run({ type: 'begin', sessionId, now: performance.now(), held }) !== 'none') return;
      if (stateRef.current.kind !== 'starting') return;
      seq.current = 0;
      post({ type: 'voice.start', sessionId });
      const mic = new MicCapture({
        onChunk: (data) => post({ type: 'voice.audio', sessionId, seq: seq.current++, data }),
        onLevel: (value) => {
          if (stateRef.current.kind === 'listening') run({ type: 'level', value });
        },
      });
      capture.current = mic;
      mic.start().then(
        () => run({ type: 'mic_ready', sessionId }),
        (err: unknown) => {
          const problem = err instanceof MicError ? err.problem : 'other';
          post({
            type: 'voice.micProblem',
            problem,
            detail: err instanceof Error ? err.message.slice(0, 300) : undefined,
          });
          run({ type: 'mic_failed', problem });
        },
      );
    },
    [run],
  );

  /** The mic button / hotkey: start if idle, else stop. */
  const toggle = useCallback(
    (held: boolean) => {
      const k = stateRef.current.kind;
      if (k === 'starting' || k === 'listening') run({ type: 'stop' });
      else if (k !== 'finishing') start(held && setupRef.current.mode === 'hold');
    },
    [run, start],
  );

  const onMessage = useCallback(
    (m: ExtensionToWebview) => {
      switch (m.type) {
        case 'voice.setup':
          setupRef.current = m.setup;
          setSetup(m.setup);
          break;
        case 'voice.hotkey': {
          const k = stateRef.current.kind;
          const now = performance.now();
          clearTimeout(releaseTimer.current);
          if (hotkey.current.press(now, k === 'starting' || k === 'listening') === 'repeat') {
            // Still held: if the repeats stop, the key was let go.
            const at = hotkey.current.releaseAt();
            if (at !== undefined) {
              releaseTimer.current = setTimeout(
                () => run({ type: 'release', now: performance.now() }),
                at - now,
              );
            }
          } else {
            toggle(true);
          }
          break;
        }
        case 'voice.partial':
          run({ type: 'partial', sessionId: m.sessionId, text: m.text });
          break;
        case 'voice.result': {
          // Only the utterance we're waiting for lands; a cancelled one's late result is dropped.
          const before = stateRef.current;
          if (before.kind !== 'finishing' || before.sessionId !== m.sessionId) break;
          run({ type: 'result', sessionId: m.sessionId });
          onLandedRef.current({ text: m.text, chips: m.chips, result: m.result }, setupRef.current);
          break;
        }
        case 'voice.error':
          run({
            type: 'error',
            sessionId: m.sessionId,
            message: m.message,
            hint: m.hint,
            action: m.action,
          });
          break;
        default:
          break;
      }
    },
    [run, toggle],
  );
  useBridge(onMessage);

  // Hold-to-talk: releasing the hotkey (Space or Alt) or the mic button ends the utterance;
  // Escape cancels. Attached once and checked against the live state, so a key pressed in the
  // same frame the strip appears is never missed; idle typing is never affected.
  useEffect(() => {
    const busy = () =>
      stateRef.current.kind === 'starting' || stateRef.current.kind === 'listening';
    const onKeyUp = (e: KeyboardEvent) => {
      if (busy() && (e.key === ' ' || e.key === 'Alt' || e.key === 'Control')) {
        run({ type: 'release', now: performance.now() });
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (busy() && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        run({ type: 'cancel' });
      }
    };
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [run]);

  // Never leave the mic open if the panel goes away mid-utterance.
  useEffect(
    () => () => {
      clearTimeout(releaseTimer.current);
      capture.current?.stop();
    },
    [],
  );

  return {
    state,
    setup,
    toggle,
    release: () => run({ type: 'release', now: performance.now() }),
    cancel: () => run({ type: 'cancel' }),
    dismiss: () => run({ type: 'dismiss' }),
  };
}
