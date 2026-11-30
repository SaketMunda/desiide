import { describe, expect, it } from 'vitest';
import { ChunkBuffer, downsample, floatTo16, level, toBase64 } from './pcm.ts';
import {
  HotkeyTracker,
  RELEASE_GAP_MS,
  TAP_MS,
  insertDictation,
  voiceReducer,
  type VoiceEvent,
  type VoiceState,
} from './state.ts';

describe('pcm', () => {
  it('downsamples 48 kHz → 16 kHz by averaging windows of 3', () => {
    const input = Float32Array.from([0, 0.3, 0.6, 1, 1, 1, -1, -1, -1]);
    const out = downsample(input, 48_000, 16_000);
    expect(Array.from(out).map((v) => +v.toFixed(3))).toEqual([0.3, 1, -1]);
    expect(downsample(input, 16_000, 16_000)).toBe(input);
    expect(() => downsample(input, 8_000, 16_000)).toThrow(/upsample/);
  });

  it('converts to little-endian int16 and clips', () => {
    const bytes = floatTo16(Float32Array.from([0, 1, -1, 2]));
    const v = new DataView(bytes.buffer);
    expect([
      v.getInt16(0, true),
      v.getInt16(2, true),
      v.getInt16(4, true),
      v.getInt16(6, true),
    ]).toEqual([0, 32767, -32768, 32767]);
  });

  it('base64 round-trips', () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256);
    const back = Uint8Array.from(atob(toBase64(bytes)), (c) => c.charCodeAt(0));
    expect(back).toEqual(bytes);
  });

  it('level is 0 for silence and rises with loudness, capped at 1', () => {
    expect(level(new Float32Array(100))).toBe(0);
    expect(level(new Float32Array(100).fill(0.05))).toBeGreaterThan(0.3);
    expect(level(new Float32Array(100).fill(1))).toBe(1);
  });

  it('chunks a stream into fixed sizes and flushes the rest', () => {
    const b = new ChunkBuffer(4);
    expect(b.push(Float32Array.from([1, 2, 3]))).toEqual([]);
    const out = b.push(Float32Array.from([4, 5, 6, 7, 8, 9]));
    expect(out.map((c) => Array.from(c))).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ]);
    expect(Array.from(b.flush() ?? [])).toEqual([9]);
    expect(b.flush()).toBeUndefined();
  });
});

function run(events: VoiceEvent[], from: VoiceState = { kind: 'idle' }) {
  let state = from;
  const effects: string[] = [];
  for (const e of events) {
    const r = voiceReducer(state, e);
    state = r.state;
    if (r.effect !== 'none') effects.push(r.effect);
  }
  return { state, effects };
}

describe('voice state machine', () => {
  it('hold to talk: press, speak, release after a while → finish', () => {
    const { state, effects } = run([
      { type: 'begin', sessionId: 's1', now: 0, held: true },
      { type: 'mic_ready', sessionId: 's1' },
      { type: 'partial', sessionId: 's1', text: 'fix the' },
      { type: 'level', value: 0.4 },
      { type: 'release', now: 2_000 },
    ]);
    expect(state).toEqual({ kind: 'finishing', sessionId: 's1', partial: 'fix the' });
    expect(effects).toEqual(['finish']);
    expect(run([{ type: 'result', sessionId: 's1' }], state).state).toEqual({ kind: 'idle' });
  });

  it('a quick tap becomes hands-free: release does nothing, the next press stops', () => {
    const tapped = run([
      { type: 'begin', sessionId: 's1', now: 0, held: true },
      { type: 'mic_ready', sessionId: 's1' },
      { type: 'release', now: TAP_MS - 50 },
    ]);
    expect(tapped.state).toMatchObject({ kind: 'listening', held: false });
    expect(tapped.effects).toEqual([]);
    expect(run([{ type: 'release', now: 9_000 }], tapped.state).effects).toEqual([]);
    expect(run([{ type: 'stop' }], tapped.state)).toMatchObject({
      state: { kind: 'finishing' },
      effects: ['finish'],
    });
  });

  it('a denied mic shows the kind message and aborts the session', () => {
    const { state, effects } = run([
      { type: 'begin', sessionId: 's1', now: 0, held: true },
      { type: 'mic_failed', problem: 'denied' },
    ]);
    expect(state).toMatchObject({
      kind: 'error',
      message: "Desiide can't hear you: microphone access is off.",
      action: 'retry',
    });
    expect(effects).toEqual(['abort']);
    expect(run([{ type: 'dismiss' }], state).state).toEqual({ kind: 'idle' });
  });

  it('ignores stale partials, results and errors from another session', () => {
    const listening = run([
      { type: 'begin', sessionId: 's2', now: 0, held: false },
      { type: 'mic_ready', sessionId: 's2' },
    ]).state;
    expect(run([{ type: 'partial', sessionId: 's1', text: 'old' }], listening).state).toBe(
      listening,
    );
    expect(run([{ type: 'result', sessionId: 's1' }], listening).state).toBe(listening);
    expect(run([{ type: 'error', sessionId: 's1', message: 'x' }], listening).state).toBe(
      listening,
    );
    expect(run([{ type: 'mic_ready', sessionId: 's1' }], listening).state).toBe(listening);
  });

  it('a second begin while busy is ignored; cancel aborts', () => {
    const listening = run([
      { type: 'begin', sessionId: 's1', now: 0, held: false },
      { type: 'mic_ready', sessionId: 's1' },
    ]).state;
    expect(run([{ type: 'begin', sessionId: 's9', now: 5, held: true }], listening).state).toBe(
      listening,
    );
    expect(run([{ type: 'cancel' }], listening)).toEqual({
      state: { kind: 'idle' },
      effects: ['abort'],
    });
  });

  it('a setup error carries its action', () => {
    expect(
      run([{ type: 'error', message: 'No speech-to-text model is set up', action: 'setup' }]).state,
    ).toMatchObject({ kind: 'error', action: 'setup' });
  });
});

describe('insertDictation', () => {
  it('inserts at the caret with spaces where words meet', () => {
    expect(insertDictation('', { start: 0, end: 0 }, ' Fix the total. ')).toEqual({
      text: 'Fix the total.',
      caret: 14,
    });
    expect(insertDictation('Please', { start: 6, end: 6 }, 'fix it')).toEqual({
      text: 'Please fix it',
      caret: 13,
    });
    expect(insertDictation('ab', { start: 1, end: 1 }, 'X')).toEqual({ text: 'a X b', caret: 3 });
    expect(insertDictation('keep old text', { start: 5, end: 8 }, 'new')).toEqual({
      text: 'keep new text',
      caret: 8,
    });
    expect(insertDictation('same', { start: 4, end: 4 }, '  ')).toEqual({ text: 'same', caret: 4 });
  });
});

describe('HotkeyTracker', () => {
  it('OS key repeats while listening mean "held"; their stopping is the release', () => {
    const t = new HotkeyTracker();
    expect(t.press(0, false)).toBe('toggle'); // starts listening
    expect(t.releaseAt()).toBeUndefined();
    expect(t.press(400, true)).toBe('repeat'); // first auto-repeat (~375 ms on macOS)
    expect(t.press(490, true)).toBe('repeat');
    expect(t.releaseAt()).toBe(490 + RELEASE_GAP_MS);
  });

  it('a quick tap then a later press is a toggle (hands-free stop)', () => {
    const t = new HotkeyTracker();
    t.press(0, false);
    expect(t.press(5_000, true)).toBe('toggle');
    expect(t.releaseAt()).toBeUndefined();
  });

  it('presses while idle are always fresh', () => {
    const t = new HotkeyTracker();
    t.press(0, false);
    expect(t.press(100, false)).toBe('toggle');
  });
});
