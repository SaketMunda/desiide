import * as z from 'zod';
import { ModelError, toModelError } from '../errors.ts';
import { redact } from '../redact.ts';
import type {
  SpeechProviderContext,
  Transcriber,
  TranscribeSession,
  WebSocketFactory,
  WebSocketLike,
} from './types.ts';
import { WS_OPEN } from './types.ts';

/** Deepgram's own API: picking the provider is the user configuring this endpoint. */
export const DEEPGRAM_DEFAULT_BASE_URL = 'https://api.deepgram.com/v1';
/** How long `finish` waits for the last results after `CloseStream`. */
const FINISH_TIMEOUT_MS = 10_000;
/** Deepgram's keyterm prompting is capped; the most specific words come first. */
const MAX_KEYTERMS = 50;

const Results = z.object({
  type: z.literal('Results'),
  is_final: z.boolean().optional(),
  channel: z.object({
    alternatives: z.array(z.object({ transcript: z.string() })).min(1),
  }),
});
const ErrorMessage = z.object({
  type: z.literal('Error'),
  description: z.string().optional(),
  message: z.string().optional(),
});

const defaultWebSocket: WebSocketFactory = (url, protocols) =>
  new WebSocket(url, protocols) as unknown as WebSocketLike;

/** The `wss://…/listen` URL with the session's parameters. */
export function deepgramListenUrl(
  baseUrl: string,
  model: string,
  options: { sampleRate: number; language?: string | undefined; vocabulary: readonly string[] },
): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}/listen`);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  const q = url.searchParams;
  q.set('model', model);
  q.set('encoding', 'linear16');
  q.set('sample_rate', String(options.sampleRate));
  q.set('channels', '1');
  q.set('interim_results', 'true');
  q.set('smart_format', 'true');
  q.set('punctuate', 'true');
  if (options.language) q.set('language', options.language);
  // Keyterm prompting is a Nova-3 feature; older models ignore or reject it.
  if (model.startsWith('nova-3')) {
    const seen = new Set<string>();
    for (const w of options.vocabulary) {
      const term = w.trim();
      if (!term || seen.has(term) || term.length > 50) continue;
      seen.add(term);
      q.append('keyterm', term);
      if (seen.size >= MAX_KEYTERMS) break;
    }
  }
  return url.toString();
}

/**
 * Deepgram live transcription over a WebSocket: audio streams while the person talks, partials
 * come back as they speak, and the final text arrives right after they let go. The key travels in
 * the `Sec-WebSocket-Protocol` header (`token, <key>`), Deepgram's documented browser-safe form.
 */
export function createDeepgramTranscriber(ctx: SpeechProviderContext): Transcriber {
  const { config } = ctx;
  const baseUrl = config.baseUrl ?? DEEPGRAM_DEFAULT_BASE_URL;
  const makeSocket = ctx.webSocket ?? defaultWebSocket;

  return {
    id: config.id,
    provider: 'deepgram',
    model: config.model,
    streaming: true,
    open(options): TranscribeSession {
      const finals: string[] = [];
      let interim = '';
      let pending: Uint8Array[] = [];
      let socket: WebSocketLike | undefined;
      let failure: ModelError | undefined;
      let closed = false;
      let aborted = false;
      let finishing = false;
      const closeWaiters: Array<() => void> = [];
      const abortController = new AbortController();

      const text = () => [...finals, interim].filter(Boolean).join(' ').trim();
      const fail = (err: ModelError) => {
        failure ??= err;
      };
      const markClosed = () => {
        closed = true;
        for (const w of closeWaiters.splice(0)) w();
      };

      const connect = async () => {
        let key: string | undefined;
        try {
          key = await ctx.apiKey(abortController.signal);
        } catch (err) {
          fail(toModelError(err, abortController.signal, ctx.secrets()));
          markClosed();
          return;
        }
        if (aborted) return markClosed();
        if (!key) {
          fail(
            new ModelError('auth', `Speech model "${config.id}" has no API key`, {
              hint: 'Add your Deepgram key in Settings → Voice.',
            }),
          );
          return markClosed();
        }
        const url = deepgramListenUrl(baseUrl, config.model, {
          sampleRate: options.format.sampleRate,
          language: options.language,
          vocabulary: options.vocabulary,
        });
        let opened = false;
        let ws: WebSocketLike;
        try {
          ws = makeSocket(url, ['token', key]);
        } catch (err) {
          fail(toModelError(err, undefined, ctx.secrets()));
          return markClosed();
        }
        socket = ws;
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('open', () => {
          opened = true;
          for (const c of pending) ws.send(c);
          pending = [];
          if (finishing) ws.send(JSON.stringify({ type: 'CloseStream' }));
        });
        ws.addEventListener('message', (event) => {
          if (typeof event.data !== 'string') return;
          let json: unknown;
          try {
            json = JSON.parse(event.data);
          } catch {
            return;
          }
          const r = Results.safeParse(json);
          if (r.success) {
            const t = r.data.channel.alternatives[0]?.transcript.trim() ?? '';
            if (r.data.is_final) {
              if (t) finals.push(t);
              interim = '';
            } else {
              interim = t;
            }
            if (!finishing) options.onPartial?.(text());
            return;
          }
          const e = ErrorMessage.safeParse(json);
          if (e.success) {
            fail(
              new ModelError(
                'server',
                redact(
                  `Deepgram: ${e.data.description ?? e.data.message ?? 'error'}`,
                  ctx.secrets(),
                ),
              ),
            );
          }
        });
        ws.addEventListener('error', () => {
          if (!opened) {
            fail(
              new ModelError('network', `Couldn't connect to Deepgram for "${config.id}"`, {
                hint: 'Check your internet connection and the Deepgram key in Settings → Voice.',
              }),
            );
          }
        });
        ws.addEventListener('close', (event) => {
          if (event.code === 1008 || event.code === 4001) {
            fail(
              new ModelError('auth', 'Deepgram rejected the API key', {
                hint: 'Check the Deepgram key in Settings → Voice.',
              }),
            );
          } else if (!opened) {
            fail(
              new ModelError('network', `Couldn't connect to Deepgram for "${config.id}"`, {
                hint: 'Check your internet connection and the Deepgram key in Settings → Voice.',
              }),
            );
          }
          markClosed();
        });
      };
      void connect();

      return {
        push(pcm) {
          if (aborted || finishing) return;
          if (socket && socket.readyState === WS_OPEN) socket.send(pcm);
          else pending.push(pcm);
        },
        abort() {
          if (aborted) return;
          aborted = true;
          pending = [];
          abortController.abort();
          try {
            socket?.close(1000, 'cancelled');
          } catch {
            // already closing
          }
          markClosed();
        },
        async finish(signal) {
          if (aborted) throw new ModelError('cancelled', 'Dictation cancelled');
          finishing = true;
          if (socket && socket.readyState === WS_OPEN)
            socket.send(JSON.stringify({ type: 'CloseStream' }));
          if (!closed) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => {
                fail(new ModelError('timeout', 'Deepgram took too long to finish the transcript'));
                try {
                  socket?.close(1000, 'timeout');
                } catch {
                  // ignore
                }
                resolve();
              }, FINISH_TIMEOUT_MS);
              const onAbort = () => {
                clearTimeout(timer);
                reject(new ModelError('cancelled', 'Dictation cancelled'));
              };
              signal.addEventListener('abort', onAbort, { once: true });
              closeWaiters.push(() => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                resolve();
              });
            });
          }
          pending = [];
          const result = text();
          // A failure after real text (e.g. the socket dropped at the very end) still returns the text.
          if (failure && !result) throw failure;
          return result;
        },
      };
    },
  };
}
