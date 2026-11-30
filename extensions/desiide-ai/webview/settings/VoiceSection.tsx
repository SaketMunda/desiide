import { useEffect, useRef, useState } from 'preact/hooks';
import type { VoiceResult } from '@desiide/protocol';
import {
  SPEECH_PRESETS,
  speechPresetById,
  type SettingsState,
  type SpeechPresetId,
} from '../../shared/settings.ts';
import { post } from '../bridge.ts';
import { Badge, Button, Codicon, Segmented } from '../ui/index.ts';
import { MicCapture, MicError } from '../voice/capture.ts';
import { MIC_MESSAGES } from '../voice/state.ts';
import { Field, KeyInput, Select, TextInput, Toggle } from './fields.tsx';

export const TEST_SECONDS = 4;

export type VoiceTest =
  | { phase: 'recording'; left: number }
  | { phase: 'working' }
  | { phase: 'done'; result: VoiceResult }
  | { phase: 'error'; message: string; hint?: string };

/** Joins base64 PCM chunks (each padded on its own) into one base64 string. */
export function joinChunks(chunks: readonly string[]): string {
  let binary = '';
  for (const c of chunks) binary += atob(c);
  return btoa(binary);
}

/** The preset a saved speech model came from (by id), else the recommended one. */
function presetOf(s: SettingsState): SpeechPresetId {
  const id = s.voice.transcribe?.config.id;
  return SPEECH_PRESETS.find((p) => p.modelId === id)?.id ?? 'deepgram';
}

export function VoiceSection({
  s,
  test,
  setTest,
}: {
  s: SettingsState;
  test: VoiceTest | undefined;
  setTest(t: VoiceTest | undefined): void;
}) {
  const current = s.voice.transcribe;
  const [presetId, setPresetId] = useState<SpeechPresetId>(presetOf(s));
  const preset = speechPresetById(presetId);
  const sameAsSaved = current?.config.id === preset.modelId;
  const [model, setModel] = useState(
    sameAsSaved ? (current?.config.model ?? '') : (preset.defaultModel ?? ''),
  );
  const [baseUrl, setBaseUrl] = useState(
    sameAsSaved ? (current?.config.baseUrl ?? preset.baseUrl ?? '') : (preset.baseUrl ?? ''),
  );
  const [key, setKey] = useState('');

  const [polish, setPolish] = useState(s.voice.polish);
  const [polishModel, setPolishModel] = useState(s.voice.polishModel ?? '');
  const [mode, setMode] = useState(s.voice.mode);
  const [sendOnRelease, setSendOnRelease] = useState(s.voice.sendOnRelease);
  const [language, setLanguage] = useState(s.voice.language ?? '');
  const [vocabulary, setVocabulary] = useState(s.voice.vocabulary.join('\n'));

  const pick = (id: SpeechPresetId) => {
    const p = speechPresetById(id);
    setPresetId(id);
    const saved = current?.config.id === p.modelId;
    setModel(saved ? (current?.config.model ?? '') : (p.defaultModel ?? ''));
    setBaseUrl(saved ? (current?.config.baseUrl ?? p.baseUrl ?? '') : (p.baseUrl ?? ''));
    setKey('');
  };

  const saveModel = () => {
    const k = key.trim();
    post({
      type: 'settings.saveVoiceModel',
      preset: presetId,
      model: model.trim(),
      ...(preset.local || presetId === 'openai' ? { baseUrl: baseUrl.trim() } : {}),
      ...(k ? { key: k } : {}),
    });
    setKey('');
  };
  const savePrefs = () =>
    post({
      type: 'settings.setVoice',
      polish,
      polishModel,
      mode,
      sendOnRelease,
      language: language.trim(),
      vocabulary: vocabulary
        .split('\n')
        .map((w) => w.trim())
        .filter(Boolean)
        .slice(0, 500),
    });

  const keyNeeded =
    preset.keyRef !== undefined &&
    !(sameAsSaved && current?.keyStatus === 'set') &&
    key.trim() === '';

  return (
    <div class="ds-stack">
      <p class="ds-lede">
        Talk instead of typing. Hold <kbd>{s.voice.hotkey}</kbd> anywhere in Desiide, say what you
        want in your own words, and let go. Desiide tidies it up (fillers, self-corrections, code
        names) and drops it in the Prompt Box. A quick tap starts hands-free; tap again to finish.
      </p>

      <div class="ds-panel">
        <h2 class="ds-h2">Speech to text</h2>
        <div class="ds-voice-presets" role="radiogroup" aria-label="Speech-to-text service">
          {SPEECH_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={presetId === p.id}
              class={`ds-voice-preset${presetId === p.id ? ' is-on' : ''}`}
              onClick={() => pick(p.id)}
            >
              <span class="ds-voice-preset__head">
                <Codicon name={p.local ? 'device-desktop' : 'cloud'} />
                <span>{p.label}</span>
                {current?.config.id === p.modelId && <Badge tone="done">in use</Badge>}
              </span>
              <span class="ds-voice-preset__blurb">{p.blurb}</span>
            </button>
          ))}
        </div>
        <div class="ds-grid">
          <Field label="Model">
            {(id) => (
              <TextInput
                id={id}
                value={model}
                placeholder={preset.modelPlaceholder}
                onValue={setModel}
              />
            )}
          </Field>
          {(preset.local || presetId === 'openai') && (
            <Field
              label="Server"
              hint={
                preset.local
                  ? 'Your local Whisper server, e.g. speaches or whisper.cpp with an OpenAI-compatible API.'
                  : undefined
              }
            >
              {(id, hint) => (
                <TextInput
                  id={id}
                  type="url"
                  aria-describedby={hint}
                  value={baseUrl}
                  placeholder={preset.baseUrl ?? 'https://…'}
                  onValue={setBaseUrl}
                />
              )}
            </Field>
          )}
          {preset.keyRef && (
            <Field
              label="API key"
              hint={
                sameAsSaved && current?.keyStatus === 'set'
                  ? 'A key is saved. Leave blank to keep it.'
                  : `Stored in your system keychain.${preset.keyUrlHint ? ` Get one at ${preset.keyUrlHint}.` : ''}`
              }
            >
              {(id, hint) => (
                <KeyInput
                  id={id}
                  aria-describedby={hint}
                  value={key}
                  placeholder={
                    sameAsSaved && current?.keyStatus === 'set'
                      ? '••••••••  (saved)'
                      : 'Paste your key'
                  }
                  onValue={setKey}
                />
              )}
            </Field>
          )}
        </div>
        <p class="ds-voice-where">
          <Codicon name={preset.local ? 'lock' : 'globe'} />
          {preset.local
            ? 'Your voice stays on this computer.'
            : `Your voice goes to ${preset.label} while you talk, and nowhere else. It's never saved.`}
        </p>
        <div class="ds-actions">
          <Button icon="check" disabled={model.trim() === '' || keyNeeded} onClick={saveModel}>
            {sameAsSaved ? 'Save' : `Use ${preset.label}`}
          </Button>
        </div>
      </div>

      <div class="ds-panel">
        <h2 class="ds-h2">Try it</h2>
        <VoiceTestPanel ready={current !== undefined} test={test} setTest={setTest} />
      </div>

      <div class="ds-panel">
        <h2 class="ds-h2">How it behaves</h2>
        <Field label="The voice key">
          {() => (
            <Segmented
              label="The voice key"
              options={[
                { value: 'hold', label: 'Hold to talk' },
                { value: 'toggle', label: 'Tap to start, tap to stop' },
              ]}
              value={mode}
              onChange={setMode}
            />
          )}
        </Field>
        <Toggle
          checked={sendOnRelease}
          onChange={setSendOnRelease}
          label="Send right away"
          description="Send the task as soon as your words land. Off: you get a moment to check them first."
        />
        <Toggle
          checked={polish}
          onChange={setPolish}
          label="Tidy up what I say"
          description="A fast model removes fillers, applies your corrections, and spells code names right. It only sees your words and file or symbol names, never file contents."
        />
        <div class="ds-grid">
          <Field label="Tidy-up model" hint="Pick your fastest model. Default: your cheap model.">
            {(id, hint) => (
              <Select
                id={id}
                describedBy={hint}
                value={polishModel}
                onValue={setPolishModel}
                options={[
                  { value: '', label: 'Same as cheap' },
                  ...s.models.map((m) => ({ value: m.config.id, label: m.config.id })),
                ]}
              />
            )}
          </Field>
          <Field label="Language" hint="Like en or hi. Empty = detect it.">
            {(id, hint) => (
              <TextInput
                id={id}
                aria-describedby={hint}
                value={language}
                placeholder="detect"
                onValue={setLanguage}
              />
            )}
          </Field>
        </div>
        <Field label="Words to always get right" hint="One per line: names, product terms, jargon.">
          {(id, hint) => (
            <textarea
              id={id}
              class="ds-input ds-textarea"
              rows={4}
              aria-describedby={hint}
              spellcheck={false}
              value={vocabulary}
              onInput={(e) => setVocabulary(e.currentTarget.value)}
            />
          )}
        </Field>
        <div class="ds-actions">
          <Button icon="check" onClick={savePrefs}>
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}

function VoiceTestPanel({
  ready,
  test,
  setTest,
}: {
  ready: boolean;
  test: VoiceTest | undefined;
  setTest(t: VoiceTest | undefined): void;
}) {
  const mic = useRef<MicCapture | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  useEffect(
    () => () => {
      clearInterval(timer.current);
      mic.current?.stop();
    },
    [],
  );

  const record = async () => {
    const chunks: string[] = [];
    const capture = new MicCapture({ onChunk: (d) => chunks.push(d), onLevel: () => undefined });
    mic.current = capture;
    setTest({ phase: 'recording', left: TEST_SECONDS });
    try {
      await capture.start();
    } catch (err) {
      const m = MIC_MESSAGES[err instanceof MicError ? err.problem : 'other'];
      setTest({ phase: 'error', message: m.message, ...(m.hint ? { hint: m.hint } : {}) });
      return;
    }
    let left = TEST_SECONDS;
    timer.current = setInterval(() => {
      left -= 1;
      if (left > 0) {
        setTest({ phase: 'recording', left });
        return;
      }
      clearInterval(timer.current);
      capture.stop();
      mic.current = undefined;
      setTest({ phase: 'working' });
      post({ type: 'settings.testVoice', pcm: joinChunks(chunks) });
    }, 1000);
  };

  if (!ready) return <p class="ds-muted">Pick a speech-to-text service above first.</p>;
  return (
    <div class="ds-voice-test" aria-live="polite">
      <div class="ds-actions">
        <Button
          icon={test?.phase === 'recording' ? 'mic-filled' : 'mic'}
          variant="secondary"
          disabled={test?.phase === 'recording' || test?.phase === 'working'}
          onClick={() => void record()}
        >
          {test?.phase === 'recording'
            ? `Listening… ${test.left}`
            : test?.phase === 'working'
              ? 'Tidying up…'
              : `Say something (${TEST_SECONDS} s)`}
        </Button>
      </div>
      {test?.phase === 'done' && (
        <dl class="ds-voice-result">
          <div>
            <dt>You said</dt>
            <dd>{test.result.raw || '(nothing heard)'}</dd>
          </div>
          <div>
            <dt>Desiide wrote</dt>
            <dd class="is-final">{test.result.text || '(nothing)'}</dd>
          </div>
          <div class="ds-voice-result__meta">
            <dt>Time</dt>
            <dd>
              heard in {test.result.timings.transcribeMs} ms
              {test.result.timings.polishMs !== undefined
                ? ` · tidied in ${test.result.timings.polishMs} ms`
                : ''}
              {!test.result.polished && test.result.polishSkipped
                ? ` · not tidied (${test.result.polishSkipped.replace('_', ' ')})`
                : ''}
            </dd>
          </div>
        </dl>
      )}
      {test?.phase === 'error' && (
        <p class="ds-voice-error" role="alert">
          <Codicon name="warning" /> {test.message}
          {test.hint && <span class="ds-muted"> {test.hint}</span>}
        </p>
      )}
    </div>
  );
}
