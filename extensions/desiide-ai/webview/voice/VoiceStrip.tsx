import { useEffect, useRef, useState } from 'preact/hooks';
import type { VoiceSetup } from '../../shared/voice/model.ts';
import { Button, Codicon } from '../ui/index.ts';
import type { VoiceState } from './state.ts';

const BARS = 7;

/** The last few loudness values, so the bars move like a little live waveform. */
function useLevels(level: number, active: boolean): number[] {
  const [levels, setLevels] = useState<number[]>(() => new Array<number>(BARS).fill(0));
  const last = useRef(0);
  useEffect(() => {
    if (!active) {
      setLevels(new Array<number>(BARS).fill(0));
      return;
    }
    const now = performance.now();
    if (now - last.current < 45) return;
    last.current = now;
    setLevels((l) => [...l.slice(1), level]);
  }, [level, active]);
  return levels;
}

export interface VoiceStripProps {
  state: VoiceState;
  setup: VoiceSetup;
  onStop(): void;
  onCancel(): void;
  onDismiss(): void;
  onRetry(): void;
  onSetup(): void;
}

/**
 * What the person sees while talking: a calm amber "listening" strip with a live waveform and their
 * words as they come (streaming transcribers), then "Tidying up…" while the polish runs. Errors are
 * kind and say what to do. Sits above the input; the input itself stays the person's.
 */
export function VoiceStrip({
  state,
  setup,
  onStop,
  onCancel,
  onDismiss,
  onRetry,
  onSetup,
}: VoiceStripProps) {
  const listening = state.kind === 'listening';
  const levels = useLevels(listening ? state.level : 0, listening);

  if (state.kind === 'idle') return null;

  if (state.kind === 'error') {
    return (
      <div class="dz-voice dz-voice--error" role="alert">
        <Codicon name="mic" />
        <div class="dz-voice__body">
          <p class="dz-voice__title">{state.message}</p>
          {state.hint && <p class="dz-voice__hint">{state.hint}</p>}
        </div>
        <div class="dz-voice__actions">
          {state.action === 'setup' ? (
            <Button variant="secondary" icon="settings-gear" onClick={onSetup}>
              Set up voice
            </Button>
          ) : (
            <Button variant="secondary" icon="refresh" onClick={onRetry}>
              Try again
            </Button>
          )}
          <button type="button" class="dz-voice__x" aria-label="Dismiss" onClick={onDismiss}>
            <Codicon name="close" />
          </button>
        </div>
      </div>
    );
  }

  const finishing = state.kind === 'finishing';
  const partial = state.kind === 'listening' || state.kind === 'finishing' ? state.partial : '';
  const held = (state.kind === 'listening' || state.kind === 'starting') && state.held;
  return (
    <div
      class={`dz-voice${finishing ? ' dz-voice--finishing' : ' dz-voice--live'}`}
      role="status"
      aria-live="polite"
    >
      <span class="dz-voice__orb" aria-hidden="true">
        <Codicon name="mic-filled" />
      </span>
      <div class="dz-voice__body">
        {finishing ? (
          <p class="dz-voice__title dz-voice__shimmer">Tidying up what you said…</p>
        ) : state.kind === 'starting' ? (
          <p class="dz-voice__title">Getting the mic…</p>
        ) : (
          <div class="dz-voice__wave" aria-hidden="true">
            {levels.map((l, i) => (
              <span
                key={i}
                class="dz-voice__bar"
                style={{ transform: `scaleY(${(0.15 + l * 0.85).toFixed(3)})` }}
              />
            ))}
          </div>
        )}
        {partial ? (
          <p class="dz-voice__partial">{partial}</p>
        ) : (
          !finishing &&
          state.kind === 'listening' && (
            <p class="dz-voice__hint">
              {setup.streaming
                ? 'Listening. Talk naturally, '
                : "Listening. Talk naturally; your words appear when you're done, "}
              {held
                ? `let go of ${setup.hotkey} to finish.`
                : `press ${setup.hotkey} or ■ to finish.`}{' '}
              Esc cancels.
            </p>
          )
        )}
      </div>
      {!finishing && (
        <div class="dz-voice__actions">
          <button
            type="button"
            class="dz-voice__stop"
            aria-label="Finish dictation"
            onClick={onStop}
          >
            <Codicon name="debug-stop" />
          </button>
          <button
            type="button"
            class="dz-voice__x"
            aria-label="Cancel dictation"
            onClick={onCancel}
          >
            <Codicon name="close" />
          </button>
        </div>
      )}
    </div>
  );
}
