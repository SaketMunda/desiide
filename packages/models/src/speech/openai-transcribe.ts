import * as z from 'zod';
import { ModelError, toModelError } from '../errors.ts';
import { httpRequest } from '../http.ts';
import type { SpeechProviderContext, Transcriber, TranscribeSession } from './types.ts';
import { concatChunks, pcmToWav, vocabularyPrompt } from './wav.ts';

const TranscriptionResponse = z.object({ text: z.string() });

/**
 * OpenAI-compatible `POST {baseUrl}/audio/transcriptions` (multipart). One adapter for OpenAI,
 * Groq, and local Whisper/Parakeet servers that speak the same API (speaches, whisper.cpp server,
 * LocalAI). Batch: the utterance is uploaded when the person lets go, as a WAV.
 */
export function createOpenAITranscriber(ctx: SpeechProviderContext): Transcriber {
  const { config } = ctx;
  if (!config.baseUrl) {
    throw new ModelError('bad_request', `Speech model "${config.id}" needs a baseUrl`, {
      hint: 'Set the server URL, e.g. https://api.groq.com/openai/v1 or http://localhost:8000/v1.',
    });
  }
  const url = `${config.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;

  return {
    id: config.id,
    provider: 'openai-compatible',
    model: config.model,
    streaming: false,
    open(options): TranscribeSession {
      let chunks: Uint8Array[] = [];
      let aborted = false;
      const abortController = new AbortController();
      return {
        push(pcm) {
          if (!aborted) chunks.push(pcm);
        },
        abort() {
          aborted = true;
          chunks = [];
          abortController.abort();
        },
        async finish(signal) {
          const combined = AbortSignal.any([signal, abortController.signal]);
          try {
            if (aborted) throw new ModelError('cancelled', 'Dictation cancelled');
            const pcm = concatChunks(chunks);
            chunks = [];
            if (pcm.byteLength === 0) return '';
            const wav = pcmToWav(pcm, options.format);
            const form = new FormData();
            form.set(
              'file',
              new Blob([wav as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }),
              'speech.wav',
            );
            form.set('model', config.model);
            form.set('response_format', 'json');
            if (options.language)
              form.set('language', options.language.split('-')[0] ?? options.language);
            const prompt = vocabularyPrompt(options.vocabulary);
            if (prompt) form.set('prompt', prompt);
            const key = await ctx.apiKey(combined);
            const res = await httpRequest(
              { url, form, ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}) },
              {
                signal: combined,
                secrets: ctx.secrets(),
                ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
                ...(ctx.logger ? { logger: ctx.logger } : {}),
              },
            );
            const parsed = TranscriptionResponse.safeParse(await res.json());
            if (!parsed.success) {
              throw new ModelError(
                'server',
                'The transcription server returned an unexpected response',
                {
                  hint: 'Check that the server speaks the OpenAI /audio/transcriptions API.',
                },
              );
            }
            return parsed.data.text.trim();
          } catch (err) {
            throw toModelError(err, combined, ctx.secrets());
          }
        },
      };
    },
  };
}
