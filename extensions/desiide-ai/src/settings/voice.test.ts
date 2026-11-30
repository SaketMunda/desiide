import type { VoiceResult } from '@desiide/protocol';
import { describe, expect, it } from 'vitest';
import type { SettingsState, SettingsToWebview } from '../../shared/settings.ts';
import { SettingsService } from './service.ts';
import { fakeSettingsDeps } from './testDeps.ts';

const SENTINEL = 'dg-SENTINEL-voice-77';
const local = {
  id: 'local',
  provider: 'ollama',
  model: 'qwen',
  baseUrl: 'http://localhost:11434/v1',
};

const lastState = (posts: SettingsToWebview[]): SettingsState => {
  const s = posts.filter((p) => p.type === 'settings.state').at(-1);
  if (s?.type !== 'settings.state') throw new Error('no state posted');
  return s.state;
};

describe('Settings → Voice (VOX-1)', () => {
  it('a Deepgram preset becomes the transcribe model; the key goes only to SecretStorage', async () => {
    const f = fakeSettingsDeps({ settings: { models: [local], roles: { cheap: 'local' } } });
    const s = new SettingsService(f.deps);
    await s.handle({
      type: 'settings.saveVoiceModel',
      preset: 'deepgram',
      model: 'nova-3',
      key: SENTINEL,
    });
    expect(f.settings.get('speechModels')).toEqual([
      {
        id: 'deepgram',
        kind: 'transcribe',
        provider: 'deepgram',
        model: 'nova-3',
        apiKey: 'secret:deepgram',
      },
    ]);
    expect(f.settings.get('roles')).toEqual({ cheap: 'local', transcribe: 'deepgram' });
    expect(f.secrets.get('deepgram')).toBe(SENTINEL);
    const state = lastState(f.posts);
    expect(state.voice.transcribe).toMatchObject({
      keyStatus: 'set',
      locality: 'cloud',
      host: 'api.deepgram.com',
    });
    expect(JSON.stringify([...f.posts, ...f.logs, ...f.writes])).not.toContain(SENTINEL);
    const pushed = f.requests.filter(([m]) => m === 'config.update').at(-1)?.[1] as {
      roles: object;
      speechModels: unknown[];
    };
    expect(pushed.roles).toMatchObject({ transcribe: 'deepgram' });
    expect(pushed.speechModels).toHaveLength(1);
  });

  it('the local preset is local, needs no key, and accepts a custom server URL', async () => {
    const f = fakeSettingsDeps({});
    const s = new SettingsService(f.deps);
    await s.handle({
      type: 'settings.saveVoiceModel',
      preset: 'local',
      model: 'whisper-large-v3',
      baseUrl: 'http://127.0.0.1:9000/v1',
    });
    expect(f.settings.get('speechModels')).toEqual([
      {
        id: 'local-whisper',
        kind: 'transcribe',
        provider: 'openai-compatible',
        model: 'whisper-large-v3',
        baseUrl: 'http://127.0.0.1:9000/v1',
        locality: 'local',
      },
    ]);
    expect(lastState(f.posts).voice.transcribe).toMatchObject({
      keyStatus: 'none',
      locality: 'local',
      host: '127.0.0.1:9000',
    });
    await s.handle({
      type: 'settings.saveVoiceModel',
      preset: 'local',
      model: 'w',
      baseUrl: 'not a url',
    });
    expect(f.posts.at(-1)).toMatchObject({ type: 'settings.notice', level: 'error' });
  });

  it('saving chat roles never drops the voice roles', async () => {
    const f = fakeSettingsDeps({
      settings: {
        models: [local],
        roles: { cheap: 'local', transcribe: 'deepgram', polish: 'local' },
        speechModels: [
          {
            id: 'deepgram',
            kind: 'transcribe',
            provider: 'deepgram',
            model: 'nova-3',
            apiKey: 'secret:deepgram',
          },
        ],
      },
    });
    const s = new SettingsService(f.deps);
    await s.handle({ type: 'settings.setRoles', roles: { cheap: 'local', strong: 'local' } });
    expect(f.settings.get('roles')).toEqual({
      transcribe: 'deepgram',
      polish: 'local',
      cheap: 'local',
      strong: 'local',
    });
    await s.handle({ type: 'settings.removeModel', id: 'local' });
    expect(f.settings.get('roles')).toEqual({ transcribe: 'deepgram' }); // polish pointed at the removed model
  });

  it('voice preferences save, and polish must name a chat model', async () => {
    const f = fakeSettingsDeps({ settings: { models: [local], roles: { cheap: 'local' } } });
    const s = new SettingsService(f.deps);
    const base = {
      type: 'settings.setVoice' as const,
      polish: true,
      mode: 'toggle' as const,
      sendOnRelease: true,
      language: 'en',
      vocabulary: ['Desiide', 'Jev'],
    };
    await s.handle({ ...base, polishModel: 'gone' });
    expect(f.posts.at(-1)).toMatchObject({
      type: 'settings.notice',
      level: 'error',
      message: 'Unknown model: gone.',
    });
    await s.handle({ ...base, polishModel: 'local' });
    expect(lastState(f.posts).voice).toMatchObject({
      polish: true,
      polishModel: 'local',
      mode: 'toggle',
      sendOnRelease: true,
      language: 'en',
      vocabulary: ['Desiide', 'Jev'],
    });
    await s.handle({ ...base, polishModel: '', language: '' });
    expect(f.settings.get('roles')).toEqual({ cheap: 'local' });
    expect(lastState(f.posts).voice.language).toBeUndefined();
  });

  it('Test runs the recording through the real pipeline in pieces, and reports errors kindly', async () => {
    const result: VoiceResult = {
      raw: 'hello desiide',
      text: 'Hello, Desiide.',
      polished: true,
      timings: { transcribeMs: 200, polishMs: 300, totalMs: 500 },
      models: { transcribe: 'deepgram', polish: 'local' },
    };
    const f = fakeSettingsDeps({
      handlers: {
        'voice.start': () => ({ ok: true }),
        'voice.audio': () => ({ ok: true }),
        'voice.stop': () => result,
      },
    });
    const s = new SettingsService(f.deps);
    const pcm = 'A'.repeat(150_000); // > 2 pieces of 64k chars
    await s.handle({ type: 'settings.testVoice', pcm });
    const audio = f.requests
      .filter(([m]) => m === 'voice.audio')
      .map(([, p]) => p as { seq: number; data: string });
    expect(audio.map((a) => a.seq)).toEqual([0, 1, 2]);
    expect(audio.map((a) => a.data).join('')).toBe(pcm);
    expect(f.posts.at(-1)).toEqual({ type: 'settings.voiceTest', result });

    const g = fakeSettingsDeps({
      request: () =>
        Promise.reject(
          Object.assign(new Error('No speech-to-text model is set up'), {
            data: { hint: 'Open Settings → Voice and pick a speech-to-text model.' },
          }),
        ),
    });
    await new SettingsService(g.deps).handle({ type: 'settings.testVoice', pcm: 'AAAA' });
    expect(g.posts.at(-1)).toEqual({
      type: 'settings.voiceTest',
      error: {
        message: 'No speech-to-text model is set up',
        hint: 'Open Settings → Voice and pick a speech-to-text model.',
      },
    });
  });
});
