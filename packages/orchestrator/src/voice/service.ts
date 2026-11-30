import {
  ModelError,
  type ModelAdapter,
  type SpeechRegistry,
  type TranscribeSession,
} from '@desiide/models';
import {
  MAX_VOICE_SECONDS,
  type AudioFormat,
  type DesiideConfig,
  type VoiceResult,
  type VoiceVocabulary,
} from '@desiide/protocol';
import { ErrorCodes, ResponseError } from 'vscode-jsonrpc/node';
import type { Host } from '../host/host.ts';
import { polishTranscript } from './polish.ts';

export interface VoiceServiceOptions {
  speech: SpeechRegistry;
  /** The chat model for the polish pass; throws when none is configured. */
  polishModel(): ModelAdapter;
  config(): DesiideConfig;
  logger?: { debug(obj: object, msg?: string): void; info(obj: object, msg?: string): void };
  now?: () => number;
}

interface Session {
  id: string;
  /** Silences further partials. */
  end(): void;
  transcribe: TranscribeSession;
  modelId: string;
  format: AudioFormat;
  vocabulary: VoiceVocabulary;
  nextSeq: number;
  bytes: number;
  /** Past MAX_VOICE_SECONDS: further audio is dropped and the person is told on stop. */
  capped: boolean;
}

/** One RPC error shape the extension can show as-is: message + hint + kind. */
function rpcError(err: unknown): ResponseError<{ kind: string; hint?: string }> {
  if (err instanceof ResponseError) return err as ResponseError<{ kind: string; hint?: string }>;
  const e =
    err instanceof ModelError
      ? err
      : new ModelError('unknown', err instanceof Error ? err.message : String(err));
  return new ResponseError(
    e.kind === 'bad_request' ? ErrorCodes.InvalidParams : ErrorCodes.InternalError,
    e.message,
    {
      kind: e.kind,
      ...(e.hint ? { hint: e.hint } : {}),
    },
  );
}

/**
 * VOX-1 in the orchestrator: `voice.start/audio/stop/cancel`. Audio lives only in the session (and
 * the transcriber's buffer) and is dropped when the session ends. Only one session at a time: a
 * new start cancels the previous one, because there is one microphone.
 * Logs carry sizes and timings only, never audio or transcript text at `info`.
 */
export function registerVoiceHandlers(host: Host, opts: VoiceServiceOptions): { active(): number } {
  const sessions = new Map<string, Session>();
  const now = opts.now ?? Date.now;
  const log = opts.logger;

  const drop = (id: string) => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    s.end();
    s.transcribe.abort();
  };
  host.onShutdown(() => {
    for (const id of [...sessions.keys()]) drop(id);
  });

  host.register('voice.start', ({ sessionId, format, vocabulary }) => {
    for (const id of [...sessions.keys()]) drop(id);
    const config = opts.config();
    let transcriber;
    try {
      transcriber = opts.speech.transcriber();
    } catch (err) {
      throw rpcError(err);
    }
    const words = [
      ...config.voice.vocabulary,
      ...vocabulary.symbols,
      ...vocabulary.files.map((f) => f.split('/').pop() ?? f),
    ];
    let ended = false;
    const alive = () => !ended;
    const transcribe = transcriber.open({
      format,
      ...(config.voice.language ? { language: config.voice.language } : {}),
      vocabulary: words,
      // Checked per partial: a dropped (cancelled / replaced) session stays silent.
      onPartial: (text) => {
        if (alive()) void host.notify('voice.partial', { sessionId, text }).catch(() => undefined);
      },
    });
    sessions.set(sessionId, {
      id: sessionId,
      end: () => (ended = true),
      transcribe,
      modelId: transcriber.id,
      format,
      vocabulary,
      nextSeq: 0,
      bytes: 0,
      capped: false,
    });
    log?.debug(
      { sessionId, model: transcriber.id, streaming: transcriber.streaming },
      'voice session started',
    );
    return { ok: true };
  });

  host.register('voice.audio', ({ sessionId, seq, data }) => {
    const s = sessions.get(sessionId);
    if (!s)
      throw new ResponseError(ErrorCodes.InvalidParams, 'This dictation already ended', {
        kind: 'bad_request',
      });
    if (seq < s.nextSeq) return { ok: true }; // a duplicate: ignore
    if (seq > s.nextSeq) {
      drop(sessionId);
      throw new ResponseError(
        ErrorCodes.InvalidParams,
        'Audio arrived out of order; dictation stopped',
        { kind: 'bad_request', hint: 'Try again.' },
      );
    }
    s.nextSeq++;
    if (s.capped) return { ok: true };
    const chunk = Buffer.from(data, 'base64');
    const limit = MAX_VOICE_SECONDS * s.format.sampleRate * 2;
    if (s.bytes + chunk.byteLength > limit) {
      s.capped = true;
      return { ok: true };
    }
    s.bytes += chunk.byteLength;
    s.transcribe.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    return { ok: true };
  });

  host.register('voice.cancel', ({ sessionId }) => {
    drop(sessionId);
    return { ok: true };
  });

  host.register('voice.stop', async ({ sessionId }, { signal }): Promise<VoiceResult> => {
    const s = sessions.get(sessionId);
    if (!s)
      throw new ResponseError(ErrorCodes.InvalidParams, 'This dictation already ended', {
        kind: 'bad_request',
      });
    const start = now();
    let raw: string;
    try {
      raw = await s.transcribe.finish(signal);
    } catch (err) {
      drop(sessionId);
      throw rpcError(err);
    }
    sessions.delete(sessionId);
    s.end();
    const transcribeMs = Math.max(0, Math.round(now() - start));
    const config = opts.config();
    const base = { raw, models: { transcribe: s.modelId } };

    const finish = (
      r: Omit<VoiceResult, 'timings' | 'models' | 'raw'> & {
        polishMs?: number;
        polishModel?: string;
      },
    ): VoiceResult => {
      const result: VoiceResult = {
        raw,
        text: r.text,
        polished: r.polished,
        ...(r.polishSkipped ? { polishSkipped: r.polishSkipped } : {}),
        timings: {
          transcribeMs,
          ...(r.polishMs === undefined ? {} : { polishMs: r.polishMs }),
          totalMs: Math.max(0, Math.round(now() - start)),
        },
        models: { ...base.models, ...(r.polishModel ? { polish: r.polishModel } : {}) },
      };
      log?.info(
        {
          sessionId,
          seconds: +(s.bytes / (s.format.sampleRate * 2)).toFixed(1),
          chars: result.text.length,
          polished: result.polished,
          skipped: result.polishSkipped,
          ...result.timings,
          capped: s.capped,
        },
        'voice session finished',
      );
      return result;
    };

    if (!config.voice.polish) return finish({ text: raw, polished: false, polishSkipped: 'off' });
    if (!raw.trim()) return finish({ text: '', polished: false, polishSkipped: 'empty' });
    let adapter: ModelAdapter;
    try {
      adapter = opts.polishModel();
    } catch {
      return finish({ text: raw, polished: false, polishSkipped: 'no_model' });
    }
    const out = await polishTranscript(raw, {
      adapter,
      vocabulary: {
        files: s.vocabulary.files,
        symbols: s.vocabulary.symbols,
        words: config.voice.vocabulary,
      },
      timeoutMs: config.voice.polishTimeoutMs,
      signal,
      now,
    });
    return out.polished
      ? finish({ text: out.text, polished: true, polishMs: out.ms, polishModel: adapter.id })
      : finish({
          text: raw,
          polished: false,
          polishSkipped: out.reason,
          polishMs: out.ms,
          polishModel: adapter.id,
        });
  });

  return { active: () => sessions.size };
}
