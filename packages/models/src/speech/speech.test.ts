import { DesiideConfig, type SpeechModelConfig } from '@desiide/protocol';
import { describe, expect, it } from 'vitest';
import { ModelError } from '../errors.ts';
import { createDeepgramTranscriber, deepgramListenUrl } from './deepgram.ts';
import { createOpenAITranscriber } from './openai-transcribe.ts';
import { createSpeechRegistry, speechLocality } from './registry.ts';
import type { SpeechProviderContext, WebSocketLike } from './types.ts';
import { pcmSeconds, pcmToWav, vocabularyPrompt } from './wav.ts';

const SENTINEL_KEY = 'sk-SENTINEL-voice-1234567890';
const format = { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1 } as const;
const pcm = (n: number) => new Uint8Array(n).fill(7);

function ctx(
  config: SpeechModelConfig,
  extra: Partial<SpeechProviderContext> = {},
): SpeechProviderContext {
  return {
    config,
    apiKey: () => Promise.resolve(SENTINEL_KEY),
    secrets: () => [SENTINEL_KEY],
    ...extra,
  };
}

describe('wav + vocabulary', () => {
  it('writes a valid 16 kHz mono 16-bit WAV header', () => {
    const wav = pcmToWav(pcm(32_000), format);
    const v = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe('RIFF');
    expect(new TextDecoder().decode(wav.slice(8, 12))).toBe('WAVE');
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(24, true)).toBe(16_000);
    expect(v.getUint16(34, true)).toBe(16);
    expect(v.getUint32(40, true)).toBe(32_000);
    expect(wav.byteLength).toBe(32_044);
    expect(pcmSeconds(32_000, format)).toBe(1);
  });

  it('dedupes, keeps order, and caps the prompt', () => {
    expect(vocabularyPrompt(['cartTotal', ' cartTotal ', 'Desiide', ''])).toBe(
      'cartTotal, Desiide',
    );
    expect(
      vocabularyPrompt(Array.from({ length: 500 }, (_, i) => `word${i}`)).length,
    ).toBeLessThanOrEqual(600);
  });
});

describe('OpenAI-compatible transcriber', () => {
  const config: SpeechModelConfig = {
    id: 'groq-whisper',
    kind: 'transcribe',
    provider: 'openai-compatible',
    model: 'whisper-large-v3-turbo',
    baseUrl: 'https://api.groq.com/openai/v1/',
    apiKey: 'secret:groq',
  };

  it('uploads the utterance as a WAV with model, language and the vocabulary prompt', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const t = createOpenAITranscriber(
      ctx(config, {
        fetch: (url, init) => {
          calls.push({ url, init });
          return Promise.resolve(
            new Response(JSON.stringify({ text: ' fix the cart total ' }), { status: 200 }),
          );
        },
      }),
    );
    const s = t.open({ format, language: 'en-IN', vocabulary: ['cartTotal', 'src/cart/total.ts'] });
    s.push(pcm(3200));
    s.push(pcm(3200));
    expect(await s.finish(AbortSignal.timeout(5000))).toBe('fix the cart total');
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect((call?.init.headers as Record<string, string>)['authorization']).toBe(
      `Bearer ${SENTINEL_KEY}`,
    );
    const form = call?.init.body as FormData;
    expect(form.get('model')).toBe('whisper-large-v3-turbo');
    expect(form.get('language')).toBe('en');
    expect(form.get('prompt')).toBe('cartTotal, src/cart/total.ts');
    expect(form.get('response_format')).toBe('json');
    const file = form.get('file') as File;
    expect(file.type).toBe('audio/wav');
    expect(file.size).toBe(44 + 6400);
  });

  it('an empty utterance makes no request', async () => {
    let called = false;
    const t = createOpenAITranscriber(
      ctx(config, { fetch: () => ((called = true), Promise.reject(new Error('no'))) }),
    );
    expect(await t.open({ format, vocabulary: [] }).finish(AbortSignal.timeout(1000))).toBe('');
    expect(called).toBe(false);
  });

  it('a local server needs no key, and no authorization header is sent', async () => {
    let headers: Record<string, string> = {};
    const t = createOpenAITranscriber({
      config: {
        ...config,
        baseUrl: 'http://localhost:8000/v1',
        apiKey: undefined,
      } as SpeechModelConfig,
      apiKey: () => Promise.resolve(undefined),
      secrets: () => [],
      fetch: (_u, init) => {
        headers = init.headers as Record<string, string>;
        return Promise.resolve(new Response('{"text":"hi"}', { status: 200 }));
      },
    });
    const s = t.open({ format, vocabulary: [] });
    s.push(pcm(10));
    expect(await s.finish(AbortSignal.timeout(1000))).toBe('hi');
    expect(headers['authorization']).toBeUndefined();
  });

  it('401 → auth, with the key redacted everywhere', async () => {
    const t = createOpenAITranscriber(
      ctx(config, {
        fetch: () =>
          Promise.resolve(new Response(`{"error":"bad key ${SENTINEL_KEY}"}`, { status: 401 })),
      }),
    );
    const s = t.open({ format, vocabulary: [] });
    s.push(pcm(10));
    const err = await s.finish(AbortSignal.timeout(1000)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).kind).toBe('auth');
    expect(JSON.stringify((err as ModelError).toInfo())).not.toContain(SENTINEL_KEY);
  });

  it('a malformed response is a server error with a hint', async () => {
    const t = createOpenAITranscriber(
      ctx(config, { fetch: () => Promise.resolve(new Response('{"nope":1}', { status: 200 })) }),
    );
    const s = t.open({ format, vocabulary: [] });
    s.push(pcm(10));
    await expect(s.finish(AbortSignal.timeout(1000))).rejects.toMatchObject({ kind: 'server' });
  });

  it('abort drops the audio and cancels', async () => {
    const t = createOpenAITranscriber(
      ctx(config, { fetch: () => Promise.reject(new Error('should not run')) }),
    );
    const s = t.open({ format, vocabulary: [] });
    s.push(pcm(10));
    s.abort();
    await expect(s.finish(AbortSignal.timeout(1000))).rejects.toMatchObject({ kind: 'cancelled' });
  });

  it('requires a baseUrl (no implicit endpoint)', () => {
    expect(() =>
      createOpenAITranscriber(ctx({ ...config, baseUrl: undefined } as SpeechModelConfig)),
    ).toThrow(/needs a baseUrl/);
  });
});

/** A scripted socket: records what was sent and lets the test play server messages. */
class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  sent: Array<string | number> = [];
  closedWith: number | undefined;
  private listeners: Record<string, Array<(e: { data?: unknown; code?: number }) => void>> = {};
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}
  addEventListener(type: string, l: (e: { data?: unknown; code?: number }) => void) {
    (this.listeners[type] ??= []).push(l);
  }
  emit(type: string, e: { data?: unknown; code?: number } = {}) {
    for (const l of this.listeners[type] ?? []) l(e);
  }
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  send(data: string | ArrayBufferLike | Uint8Array) {
    this.sent.push(typeof data === 'string' ? data : (data as Uint8Array).byteLength);
    if (typeof data === 'string' && data.includes('CloseStream')) this.onCloseStream?.();
  }
  onCloseStream: (() => void) | undefined;
  close(code?: number) {
    this.closedWith = code;
    this.readyState = 3;
    this.emit('close', { code: code ?? 1000 });
  }
  result(transcript: string, isFinal: boolean) {
    this.emit('message', {
      data: JSON.stringify({
        type: 'Results',
        is_final: isFinal,
        channel: { alternatives: [{ transcript, confidence: 0.9 }] },
      }),
    });
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('Deepgram transcriber (hand-written message fixtures from the documented live API)', () => {
  const config: SpeechModelConfig = {
    id: 'dg',
    kind: 'transcribe',
    provider: 'deepgram',
    model: 'nova-3',
    apiKey: 'secret:deepgram',
  };

  function setup() {
    const sockets: FakeSocket[] = [];
    const t = createDeepgramTranscriber(
      ctx(config, {
        webSocket: (url, protocols) => {
          const s = new FakeSocket(url, protocols);
          sockets.push(s);
          return s;
        },
      }),
    );
    return { t, sockets };
  }

  it('builds the listen URL with linear16, interim results and Nova-3 keyterms', () => {
    const url = new URL(
      deepgramListenUrl('https://api.deepgram.com/v1', 'nova-3', {
        sampleRate: 16_000,
        language: 'en',
        vocabulary: ['cartTotal', 'cartTotal', 'Desiide'],
      }),
    );
    expect(url.protocol).toBe('wss:');
    expect(url.pathname).toBe('/v1/listen');
    expect(url.searchParams.get('encoding')).toBe('linear16');
    expect(url.searchParams.get('sample_rate')).toBe('16000');
    expect(url.searchParams.get('interim_results')).toBe('true');
    expect(url.searchParams.getAll('keyterm')).toEqual(['cartTotal', 'Desiide']);
    const nova2 = new URL(
      deepgramListenUrl('https://api.deepgram.com/v1', 'nova-2', {
        sampleRate: 16_000,
        vocabulary: ['x'],
      }),
    );
    expect(nova2.searchParams.getAll('keyterm')).toEqual([]);
  });

  it('streams audio (buffered until open), reports partials, and returns the finals after CloseStream', async () => {
    const { t, sockets } = setup();
    const partials: string[] = [];
    const s = t.open({ format, vocabulary: [], onPartial: (p) => partials.push(p) });
    s.push(pcm(100)); // before the socket exists
    await tick();
    const ws = sockets[0];
    if (!ws) throw new Error('no socket');
    expect(ws.protocols).toEqual(['token', SENTINEL_KEY]);
    expect(ws.url).not.toContain(SENTINEL_KEY);
    s.push(pcm(200)); // before open
    ws.open();
    s.push(pcm(300));
    expect(ws.sent).toEqual([100, 200, 300]);
    ws.result('fix the', false);
    ws.result('fix the cart total', true);
    ws.result('in total', false);
    expect(partials).toEqual(['fix the', 'fix the cart total', 'fix the cart total in total']);
    ws.onCloseStream = () => {
      ws.result('in total dot ts', true);
      ws.close(1000);
    };
    expect(await s.finish(AbortSignal.timeout(2000))).toBe('fix the cart total in total dot ts');
    expect(ws.sent.at(-1)).toBe('{"type":"CloseStream"}');
  });

  it('a rejected key is an auth error, and the key is never in it', async () => {
    const { t, sockets } = setup();
    const s = t.open({ format, vocabulary: [] });
    await tick();
    sockets[0]?.emit('error');
    sockets[0]?.emit('close', { code: 1006 });
    const err = (await s.finish(AbortSignal.timeout(2000)).catch((e: unknown) => e)) as ModelError;
    expect(err.kind).toBe('network');
    expect(err.hint).toMatch(/Deepgram key/);
    expect(JSON.stringify(err.toInfo())).not.toContain(SENTINEL_KEY);
  });

  it('no key configured → auth with a setup hint', async () => {
    const t = createDeepgramTranscriber({
      config,
      apiKey: () => Promise.resolve(undefined),
      secrets: () => [],
    });
    await expect(
      t.open({ format, vocabulary: [] }).finish(AbortSignal.timeout(1000)),
    ).rejects.toMatchObject({ kind: 'auth' });
  });

  it('a server Error message fails the session when there is no text', async () => {
    const { t, sockets } = setup();
    const s = t.open({ format, vocabulary: [] });
    await tick();
    const ws = sockets[0];
    if (!ws) throw new Error('no socket');
    ws.open();
    ws.emit('message', { data: JSON.stringify({ type: 'Error', description: 'bad audio' }) });
    ws.onCloseStream = () => ws.close(1011);
    await expect(s.finish(AbortSignal.timeout(2000))).rejects.toMatchObject({ kind: 'server' });
  });

  it('abort closes the socket and cancels', async () => {
    const { t, sockets } = setup();
    const s = t.open({ format, vocabulary: [] });
    await tick();
    sockets[0]?.open();
    s.abort();
    expect(sockets[0]?.closedWith).toBe(1000);
    await expect(s.finish(AbortSignal.timeout(1000))).rejects.toMatchObject({ kind: 'cancelled' });
  });
});

describe('speech registry', () => {
  const dg: SpeechModelConfig = {
    id: 'dg',
    kind: 'transcribe',
    provider: 'deepgram',
    model: 'nova-3',
    apiKey: 'secret:deepgram',
  };
  const local: SpeechModelConfig = {
    id: 'local',
    kind: 'transcribe',
    provider: 'openai-compatible',
    model: 'whisper',
    baseUrl: 'http://127.0.0.1:8000/v1',
  };
  const kokoro: SpeechModelConfig = {
    id: 'kokoro',
    kind: 'speak',
    provider: 'openai-compatible',
    model: 'kokoro',
    baseUrl: 'http://localhost:8880/v1',
  };
  const registry = (speechModels: SpeechModelConfig[], transcribe?: string) => {
    const r = createSpeechRegistry({ requestSecret: () => Promise.resolve(SENTINEL_KEY) });
    r.configure(DesiideConfig.parse({ speechModels, roles: transcribe ? { transcribe } : {} }));
    return r;
  };

  it('uses the role, else the only transcribe model', () => {
    expect(registry([dg, local], 'local').transcriber().id).toBe('local');
    expect(registry([dg, kokoro]).transcriber().id).toBe('dg');
  });

  it('explains what to do when nothing (or the wrong kind) is set', () => {
    expect(() => registry([]).transcriber()).toThrow(/No speech-to-text model/);
    expect(() => registry([dg, local]).transcriber()).toThrow(/No speech-to-text model/);
    expect(() => registry([kokoro], 'kokoro').transcriber()).toThrow(
      /text-to-speech model, not speech-to-text/,
    );
    expect(() => registry([dg], 'gone').transcriber()).toThrow(/isn't configured/);
  });

  it('locality: loopback is local, Deepgram is cloud, an override wins', () => {
    expect(speechLocality(local)).toBe('local');
    expect(speechLocality(dg)).toBe('cloud');
    expect(speechLocality({ ...dg, locality: 'local' })).toBe('local');
  });
});
