import type { VoiceResult } from '@desiide/protocol';
import { describe, expect, it } from 'vitest';
import { VoiceService, extractMentions, voiceError, type VoiceRpc } from './service.ts';

const result = (text: string): VoiceResult => ({
  raw: 'um fix the cart total in total dot ts',
  text,
  polished: true,
  timings: { transcribeMs: 300, polishMs: 400, totalMs: 700 },
  models: { transcribe: 'stt', polish: 'p' },
});

const FILES: Record<string, number> = { 'src/cart/total.ts': 1200, 'README.md': 80 };
const fileSize = (p: string) => Promise.resolve(FILES[p]);

function setup(rpcOverrides: Partial<VoiceRpc> = {}) {
  const calls: Array<[string, unknown]> = [];
  const posted: unknown[] = [];
  const warnings: string[] = [];
  let release: () => void = () => undefined;
  const startGate = new Promise<void>((r) => (release = r));
  const rpc: VoiceRpc = {
    start: async (p) => {
      calls.push(['start', p]);
      await startGate;
      return { ok: true };
    },
    audio: (p) => (calls.push(['audio', p.seq]), Promise.resolve({ ok: true })),
    stop: (id) => (
      calls.push(['stop', id]),
      Promise.resolve(result('Fix the cart total in @src/cart/total.ts.'))
    ),
    cancel: (id) => (calls.push(['cancel', id]), Promise.resolve({ ok: true })),
    ...rpcOverrides,
  };
  const service = new VoiceService({
    rpc,
    vocabulary: () => Promise.resolve({ files: ['src/cart/total.ts'], symbols: ['cartTotal'] }),
    fileSize,
    setup: () => ({
      ready: true,
      mode: 'hold',
      sendOnRelease: false,
      hotkey: '⌥Space',
      streaming: true,
    }),
    post: (m) => posted.push(m),
    log: {
      info: () => undefined,
      warn: (m: string) => warnings.push(m),
      error: () => undefined,
      debug: () => undefined,
    } as never,
  });
  return { service, calls, posted, warnings, release };
}

describe('VoiceService', () => {
  it('audio waits for voice.start and stays in order; stop posts text + chips', async () => {
    const { service, calls, posted, release } = setup();
    service.start('v1');
    service.audio('v1', 0, 'AA==');
    service.audio('v1', 1, 'AA==');
    const stopping = service.stop('v1');
    await new Promise((r) => setTimeout(r, 5));
    expect(calls.map((c) => c[0])).toEqual(['start']); // nothing overtakes start
    release();
    await stopping;
    expect(calls).toEqual([
      [
        'start',
        {
          sessionId: 'v1',
          format: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
          vocabulary: { files: ['src/cart/total.ts'], symbols: ['cartTotal'] },
        },
      ],
      ['audio', 0],
      ['audio', 1],
      ['stop', 'v1'],
    ]);
    expect(posted).toEqual([
      {
        type: 'voice.result',
        sessionId: 'v1',
        result: result('Fix the cart total in @src/cart/total.ts.'),
        text: 'Fix the cart total in total.ts.',
        chips: [
          {
            ref: { type: 'file', path: 'src/cart/total.ts' },
            label: 'total.ts',
            detail: 'src/cart/total.ts',
            chars: 1200,
          },
        ],
      },
    ]);
    expect(service.active).toBe(0);
  });

  it('no speech model → one error with the Set up action; later audio is dropped', async () => {
    const { service, calls, posted } = setup({
      start: () =>
        Promise.reject({
          message: 'No speech-to-text model is set up',
          data: {
            kind: 'bad_request',
            hint: 'Open Settings → Voice and pick a speech-to-text model.',
          },
        }),
    });
    service.start('v1');
    service.audio('v1', 0, 'AA==');
    await new Promise((r) => setTimeout(r, 5));
    service.audio('v1', 1, 'AA==');
    await service.stop('v1');
    expect(posted).toEqual([
      {
        type: 'voice.error',
        sessionId: 'v1',
        message: 'No speech-to-text model is set up',
        hint: 'Open Settings → Voice and pick a speech-to-text model.',
        action: 'setup',
      },
    ]);
    expect(calls.filter((c) => c[0] === 'audio')).toEqual([]);
  });

  it('a failed stop reports a retryable error', async () => {
    const { service, posted, release } = setup({
      stop: () =>
        Promise.reject({
          message: 'Deepgram rejected the API key',
          data: { kind: 'auth', hint: 'Check the key.' },
        }),
    });
    release();
    service.start('v1');
    await service.stop('v1');
    expect(posted).toEqual([
      {
        type: 'voice.error',
        sessionId: 'v1',
        message: 'Deepgram rejected the API key',
        hint: 'Check the key.',
        action: 'retry',
      },
    ]);
  });

  it('a new start cancels the previous session; cancel tells the orchestrator', async () => {
    const { service, calls, release } = setup();
    release();
    service.start('v1');
    service.start('v2');
    service.cancel('v2');
    await new Promise((r) => setTimeout(r, 5));
    expect(calls.filter((c) => c[0] === 'cancel').map((c) => c[1])).toEqual(['v1', 'v2']);
    expect(service.active).toBe(0);
  });

  it('logs mic problems without the audio', () => {
    const { service, warnings } = setup();
    service.micProblem('denied', 'Permission denied');
    expect(warnings).toEqual(['Voice: microphone permission denied (Permission denied)']);
  });
});

describe('extractMentions', () => {
  it('chips real files, keeps the name in the text; unknown paths lose the @ only', async () => {
    const out = await extractMentions(
      'Update @README.md and @src/cart/total.ts, not @src/nope.ts or email@host.com',
      fileSize,
    );
    expect(out.text).toBe('Update README.md and total.ts, not src/nope.ts or email@host.com');
    expect(out.chips.map((c) => c.detail)).toEqual(['README.md', 'src/cart/total.ts']);
  });

  it('dedupes repeated mentions', async () => {
    const out = await extractMentions('@src/cart/total.ts then @src/cart/total.ts again', fileSize);
    expect(out.chips).toHaveLength(1);
    expect(out.text).toBe('total.ts then total.ts again');
  });
});

describe('voiceError', () => {
  it('reads message + hint; setup when it points at voice settings', () => {
    expect(
      voiceError({ message: 'x', data: { hint: 'Open Settings → Voice and pick one.' } }),
    ).toEqual({ message: 'x', hint: 'Open Settings → Voice and pick one.', setup: true });
    expect(voiceError(new Error('boom'))).toEqual({ message: 'boom', setup: false });
  });
});
