import type { DesiideConfig, SpeechModelConfig } from '@desiide/protocol';
import { ModelError } from '../errors.ts';
import type { FetchLike, ModelLogger } from '../http.ts';
import { inferLocality } from '../locality.ts';
import { createSecretResolver, type RequestSecret } from '../secrets.ts';
import { createDeepgramTranscriber } from './deepgram.ts';
import { createOpenAITranscriber } from './openai-transcribe.ts';
import type { SpeechProviderContext, Transcriber, WebSocketFactory } from './types.ts';

export interface SpeechRegistryOptions {
  requestSecret: RequestSecret;
  fetch?: FetchLike;
  webSocket?: WebSocketFactory;
  logger?: ModelLogger;
}

export interface SpeechRegistry {
  configure(config: DesiideConfig): void;
  /** The `transcribe` role's model. Throws an actionable `bad_request` ModelError when unset. */
  transcriber(): Transcriber;
  config(id: string): SpeechModelConfig | undefined;
  knownSecrets(): string[];
}

const SETUP_HINT = 'Open Settings → Voice and pick a speech-to-text model.';

/**
 * Speech models (ADR-024), configured like chat models and addressed by role: `roles.transcribe`
 * names a `speechModels` entry of kind `transcribe`. With exactly one such entry and no role set,
 * that one is used (as chat roles fall back to a single model).
 */
export function createSpeechRegistry(options: SpeechRegistryOptions): SpeechRegistry {
  const secrets = createSecretResolver(options.requestSecret);
  let models: SpeechModelConfig[] = [];
  let role: string | undefined;
  const cache = new Map<string, Transcriber>();

  const build = (config: SpeechModelConfig): Transcriber => {
    const ctx: SpeechProviderContext = {
      config,
      apiKey: async (signal) =>
        config.apiKey ? secrets.resolve(config.apiKey, signal) : undefined,
      secrets: () => secrets.known(),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.webSocket ? { webSocket: options.webSocket } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    };
    switch (config.provider) {
      case 'openai-compatible':
        return createOpenAITranscriber(ctx);
      case 'deepgram':
        return createDeepgramTranscriber(ctx);
    }
  };

  return {
    configure(config) {
      models = config.speechModels;
      role = config.roles.transcribe;
      cache.clear();
      secrets.clear();
    },
    transcriber() {
      const candidates = models.filter((m) => m.kind === 'transcribe');
      const chosen = role
        ? models.find((m) => m.id === role)
        : candidates.length === 1
          ? candidates[0]
          : undefined;
      if (!chosen) {
        throw new ModelError(
          'bad_request',
          role ? `The voice model "${role}" isn't configured` : 'No speech-to-text model is set up',
          { hint: SETUP_HINT },
        );
      }
      if (chosen.kind !== 'transcribe') {
        throw new ModelError(
          'bad_request',
          `"${chosen.id}" is a text-to-speech model, not speech-to-text`,
          { hint: SETUP_HINT },
        );
      }
      let t = cache.get(chosen.id);
      if (!t) {
        t = build(chosen);
        cache.set(chosen.id, t);
      }
      return t;
    },
    config: (id) => models.find((m) => m.id === id),
    knownSecrets: () => secrets.known(),
  };
}

/** Where a speech model runs (ADR-017 rules; Deepgram without a baseUrl is cloud). */
export function speechLocality(config: SpeechModelConfig): 'local' | 'cloud' {
  if (config.locality) return config.locality;
  return config.baseUrl
    ? inferLocality({ provider: 'openai-compatible', baseUrl: config.baseUrl })
    : 'cloud';
}
