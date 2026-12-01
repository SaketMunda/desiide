import {
  ModelError,
  type SpeechRegistry,
  type Transcriber,
  type TranscribeOptions,
} from '@desiide/models';
import { createFakeModelAdapter, type FakeModelAdapter } from '@desiide/models/testing';
import { DesiideConfig, MAX_VOICE_SECONDS, PROTOCOL_VERSION, VoiceResult } from '@desiide/protocol';
import { PassThrough } from 'node:stream';
import pino from 'pino';
import { createMessageConnection, type MessageConnection } from 'vscode-jsonrpc/node';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost } from '../host/host.ts';
import { cleanOutput, plausible, polishPrompt } from './polish.ts';
import { registerVoiceHandlers } from './service.ts';

const SENTINEL = 'purple elephant sentinel';
const format = { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1 } as const;
const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString('base64');

/** A transcriber that returns a scripted transcript and records what it was given. */
class ScriptedTranscriber implements Transcriber {
  readonly id = 'stt';
  readonly provider = 'openai-compatible' as const;
  readonly model = 'whisper';
  readonly streaming = true;
  pushed = 0;
  aborted = 0;
  lastOptions: TranscribeOptions | undefined;
  constructor(
    public transcript: string,
    public fail?: ModelError,
  ) {}
  open(options: TranscribeOptions) {
    this.lastOptions = options;
    options.onPartial?.('partial words');
    return {
      push: (pcm: Uint8Array) => {
        this.pushed += pcm.byteLength;
      },
      abort: () => {
        this.aborted++;
      },
      finish: () => (this.fail ? Promise.reject(this.fail) : Promise.resolve(this.transcript)),
    };
  }
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(opts: {
  transcriber?: ScriptedTranscriber | 'none';
  polish?: FakeModelAdapter | 'none';
  config?: Partial<DesiideConfig>;
}) {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const server = createMessageConnection(toServer, toClient);
  const client: MessageConnection = createMessageConnection(toClient, toServer);
  const logLines: string[] = [];
  const logger = pino({ level: 'info' }, { write: (l: string) => void logLines.push(l) });
  const host = createHost({ connection: server, logger: pino({ level: 'silent' }) });
  cleanups.push(
    () => host.shutdown('test done'),
    () => client.dispose(),
  );
  const transcriber =
    opts.transcriber ?? new ScriptedTranscriber('um so fix the uh cart total in total dot ts');
  const speech: SpeechRegistry = {
    configure: () => undefined,
    transcriber: () => {
      if (transcriber === 'none')
        throw new ModelError('bad_request', 'No speech-to-text model is set up', {
          hint: 'Open Settings → Voice and pick a speech-to-text model.',
        });
      return transcriber;
    },
    config: () => undefined,
    knownSecrets: () => [],
  };
  const polish =
    opts.polish ??
    createFakeModelAdapter({
      id: 'groq-fast',
      turns: [{ text: 'Fix the cart total in @src/cart/total.ts' }],
    });
  const config = DesiideConfig.parse(opts.config ?? {});
  const voice = registerVoiceHandlers(host, {
    speech,
    config: () => config,
    polishModel: () => {
      if (polish === 'none') throw new ModelError('bad_request', 'no models');
      return polish;
    },
    logger: logger.child({ component: 'voice' }),
  });
  const partials: unknown[] = [];
  client.onNotification('voice.partial', (p: unknown) => void partials.push(p));
  server.listen();
  client.listen();
  await client.sendRequest('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: 'test', version: '1.0.0' },
    workspaceRoots: ['/tmp/ws'],
  });
  const send = <T>(method: string, params: unknown) =>
    client.sendRequest(method, params) as Promise<T>;
  return { client, send, transcriber, polish, partials, logLines, voice };
}

const vocabulary = {
  files: ['src/cart/total.ts', 'src/cart/total.test.ts'],
  symbols: ['cartTotal', 'roundCents'],
};

describe('voice.* over JSON-RPC', () => {
  it('start → audio → stop returns the polished text, with timings and models', async () => {
    const { send, transcriber, polish, partials } = await setup({
      config: { voice: { vocabulary: ['Desiide'] } } as Partial<DesiideConfig>,
    });
    await send('voice.start', { sessionId: 'v1', format, vocabulary });
    await send('voice.audio', { sessionId: 'v1', seq: 0, data: b64(3200) });
    await send('voice.audio', { sessionId: 'v1', seq: 1, data: b64(3200) });
    await send('voice.audio', { sessionId: 'v1', seq: 1, data: b64(3200) }); // duplicate: ignored
    const result = VoiceResult.parse(await send('voice.stop', { sessionId: 'v1' }));
    expect(result).toMatchObject({
      raw: 'um so fix the uh cart total in total dot ts',
      text: 'Fix the cart total in @src/cart/total.ts',
      polished: true,
      models: { transcribe: 'stt', polish: 'groq-fast' },
    });
    expect(result.timings.totalMs).toBeGreaterThanOrEqual(result.timings.transcribeMs);
    if (transcriber === 'none' || polish === 'none') throw new Error('setup');
    expect(transcriber.pushed).toBe(6400);
    // The transcriber gets the vocabulary as words (file basenames, symbols, the user's words).
    expect(transcriber.lastOptions?.vocabulary).toEqual([
      'Desiide',
      'cartTotal',
      'roundCents',
      'total.ts',
      'total.test.ts',
    ]);
    // The polish prompt carries names only.
    const prompt = polish.calls[0]?.messages[0]?.content ?? '';
    expect(prompt).toContain('Files: src/cart/total.ts, src/cart/total.test.ts');
    expect(prompt).toContain('Symbols: cartTotal, roundCents');
    expect(prompt).toContain('Words: Desiide');
    expect(polish.calls[0]?.reasoning).toBe('off');
    expect(partials).toEqual([{ sessionId: 'v1', text: 'partial words' }]);
  });

  it('no speech model: start fails with the setup hint', async () => {
    const { send } = await setup({ transcriber: 'none' });
    await expect(send('voice.start', { sessionId: 'v1', format })).rejects.toMatchObject({
      message: 'No speech-to-text model is set up',
      data: { kind: 'bad_request', hint: 'Open Settings → Voice and pick a speech-to-text model.' },
    });
  });

  it('a transcriber failure surfaces its kind and hint, and the session is gone', async () => {
    const t = new ScriptedTranscriber(
      '',
      new ModelError('auth', 'Deepgram rejected the API key', { hint: 'Check the key.' }),
    );
    const { send } = await setup({ transcriber: t });
    await send('voice.start', { sessionId: 'v1', format });
    await expect(send('voice.stop', { sessionId: 'v1' })).rejects.toMatchObject({
      data: { kind: 'auth', hint: 'Check the key.' },
    });
    await expect(send('voice.stop', { sessionId: 'v1' })).rejects.toMatchObject({
      message: 'This dictation already ended',
    });
  });

  it('polish off → the raw transcript', async () => {
    const { send, polish } = await setup({
      config: { voice: { polish: false } } as Partial<DesiideConfig>,
    });
    await send('voice.start', { sessionId: 'v1', format });
    const r = VoiceResult.parse(await send('voice.stop', { sessionId: 'v1' }));
    expect(r).toMatchObject({ polished: false, polishSkipped: 'off', text: r.raw });
    if (polish !== 'none') expect(polish.calls).toHaveLength(0);
  });

  it('polish too slow → the raw transcript, marked timeout', async () => {
    const slow = createFakeModelAdapter({ id: 'slow', turns: [{ text: 'x', hang: true }] });
    const { send } = await setup({
      polish: slow,
      config: { voice: { polishTimeoutMs: 200 } } as Partial<DesiideConfig>,
    });
    await send('voice.start', { sessionId: 'v1', format });
    const r = VoiceResult.parse(await send('voice.stop', { sessionId: 'v1' }));
    expect(r).toMatchObject({ polished: false, polishSkipped: 'timeout', text: r.raw });
  });

  it('a polish that adds things the person never said is rejected', async () => {
    const chatty = createFakeModelAdapter({
      id: 'chatty',
      turns: [
        {
          text: 'Fix the cart total. Also refactor the whole checkout module, add tests for every file, update the README and bump the version.',
        },
      ],
    });
    const { send } = await setup({ polish: chatty });
    await send('voice.start', { sessionId: 'v1', format });
    const r = VoiceResult.parse(await send('voice.stop', { sessionId: 'v1' }));
    expect(r).toMatchObject({ polished: false, polishSkipped: 'error', text: r.raw });
  });

  it('a polish cut off by the token limit is rejected (the end of what they said would be lost)', async () => {
    const cut = createFakeModelAdapter({
      id: 'cut',
      turns: [{ text: 'Fix the cart total in', stopReason: 'max_tokens' }],
    });
    const { send } = await setup({ polish: cut });
    await send('voice.start', { sessionId: 'v1', format });
    const r = VoiceResult.parse(await send('voice.stop', { sessionId: 'v1' }));
    expect(r).toMatchObject({ polished: false, polishSkipped: 'error', text: r.raw });
  });

  it('no chat model → raw, marked no_model; empty speech → empty text', async () => {
    const a = await setup({ polish: 'none' });
    await a.send('voice.start', { sessionId: 'v1', format });
    expect(VoiceResult.parse(await a.send('voice.stop', { sessionId: 'v1' }))).toMatchObject({
      polished: false,
      polishSkipped: 'no_model',
    });
    const b = await setup({ transcriber: new ScriptedTranscriber('  ') });
    await b.send('voice.start', { sessionId: 'v2', format });
    expect(VoiceResult.parse(await b.send('voice.stop', { sessionId: 'v2' }))).toMatchObject({
      text: '',
      polishSkipped: 'empty',
    });
  });

  it('out-of-order audio stops the session; a new start cancels the old one', async () => {
    const { send, transcriber, voice } = await setup({});
    await send('voice.start', { sessionId: 'v1', format });
    await expect(
      send('voice.audio', { sessionId: 'v1', seq: 3, data: b64(10) }),
    ).rejects.toMatchObject({ message: 'Audio arrived out of order; dictation stopped' });
    await send('voice.start', { sessionId: 'v2', format });
    await send('voice.start', { sessionId: 'v3', format });
    expect(voice.active()).toBe(1);
    if (transcriber !== 'none') expect(transcriber.aborted).toBe(2);
    await send('voice.cancel', { sessionId: 'v3' });
    expect(voice.active()).toBe(0);
  });

  it(`stops accepting audio after ${MAX_VOICE_SECONDS} s`, async () => {
    const { send, transcriber } = await setup({});
    await send('voice.start', { sessionId: 'v1', format });
    const chunk = 160_000; // 5 s
    const n = MAX_VOICE_SECONDS / 5 + 3;
    for (let seq = 0; seq < n; seq++)
      await send('voice.audio', { sessionId: 'v1', seq, data: b64(chunk) });
    if (transcriber !== 'none') expect(transcriber.pushed).toBe(MAX_VOICE_SECONDS * 16_000 * 2);
  });

  it('AC4 (orchestrator side): what was said never reaches the info log', async () => {
    const t = new ScriptedTranscriber(`please ${SENTINEL} now`);
    const p = createFakeModelAdapter({ id: 'p', turns: [{ text: `Please ${SENTINEL} now.` }] });
    const { send, logLines } = await setup({ transcriber: t, polish: p });
    await send('voice.start', { sessionId: 'v1', format, vocabulary });
    await send('voice.audio', { sessionId: 'v1', seq: 0, data: b64(320) });
    const r = VoiceResult.parse(await send('voice.stop', { sessionId: 'v1' }));
    expect(r.text).toContain(SENTINEL);
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join('\n')).not.toContain('sentinel');
    expect(logLines.join('\n')).not.toContain('total.ts');
  });
});

describe('polish helpers', () => {
  it('strips the wrappers models add', () => {
    expect(cleanOutput('Here is the cleaned text: Fix it.')).toBe('Fix it.');
    expect(cleanOutput('"Fix it."')).toBe('Fix it.');
    expect(cleanOutput('```\nFix it.\n```')).toBe('Fix it.');
    expect(cleanOutput('<<<\nFix it.\n>>>')).toBe('Fix it.');
  });

  it('plausible: shrinking is fine, growing a lot is not, a real utterance must not vanish', () => {
    expect(plausible('um so fix the uh cart total', 'Fix the cart total.')).toBe(true);
    expect(
      plausible(
        'fix it',
        'Fix it, and also rewrite every module in the repo to use the new API today.',
      ),
    ).toBe(false);
    expect(plausible('fix the cart total please', '')).toBe(false);
    expect(plausible('um', '')).toBe(true);
  });

  it('the prompt lists names only, and omits empty groups', () => {
    expect(polishPrompt('fix it', { files: [], symbols: ['a'], words: [] })).toBe(
      'Vocabulary (names only)\nSymbols: a\n\nTranscript:\n<<<\nfix it\n>>>',
    );
  });
});

describe('polish guards: nothing added, nothing hollowed out', () => {
  it('rejects an output that drops most of what was said', () => {
    expect(
      plausible(
        'keep it on my machine please just a small change in session dot ts',
        '@src/auth/session.ts',
      ),
    ).toBe(false);
  });
  it('accepts a self-correction that drops the retracted part', () => {
    expect(
      plausible(
        'explain what apply discount does actually no explain cart total',
        'Explain cartTotal.',
      ),
    ).toBe(true);
    expect(
      plausible(
        'open the cart file no wait the checkout file and add a loading state',
        'Open the checkout file and add a loading state.',
      ),
    ).toBe(true);
  });
  it('strips inline code marks and an echoed "Output:" label', () => {
    expect(cleanOutput('Output: The `getSession` function returns null.')).toBe(
      'The getSession function returns null.',
    );
  });
});
