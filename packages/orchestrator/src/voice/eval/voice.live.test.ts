// VOX-1 live dictation eval (AC1 accuracy, AC2 speed, AC3 local/offline). Runs only with
// DESIIDE_LIVE=1, against real providers, on recordings of eval/script.json:
//
//   DESIIDE_LIVE=1 \
//   DESIIDE_VOICE_AUDIO=<dir with 01.wav … 20.wav, 16 kHz mono 16-bit>  (default: eval/audio)
//   DESIIDE_LIVE_STT=deepgram|groq|local|none   (none = a perfect transcriber: the script's own
//     words are the transcript, so only the polish pass is measured; no audio needed)
//     deepgram: DESIIDE_LIVE_DEEPGRAM_KEY   [DESIIDE_LIVE_STT_MODEL=nova-3]
//     groq:     DESIIDE_LIVE_GROQ_KEY       [DESIIDE_LIVE_STT_MODEL=whisper-large-v3-turbo]
//     local:    DESIIDE_LIVE_STT_URL=http://localhost:8000/v1  DESIIDE_LIVE_STT_MODEL=<server model>
//   Polish (a chat model; optional, else raw transcripts are scored):
//     DESIIDE_LIVE_POLISH_URL=<openai-compatible base or ollama /v1>  DESIIDE_LIVE_POLISH_MODEL=<id>
//     [DESIIDE_LIVE_POLISH_KEY]  [DESIIDE_LIVE_POLISH_PROVIDER=openai-compatible|ollama]
//   pnpm -F @desiide/orchestrator exec vitest run src/voice/eval
//
// Audio is streamed at real-time pace in 100 ms chunks, as the microphone would, and latency is
// measured from the last chunk ("let go") to the polished text. A JSON report is written next to
// the audio. Cloud runs assert AC1 (WER ≤ 5 %, identifiers 100 %) and AC2 (p50 ≤ 1.0 s, p95 ≤ 1.8 s);
// local runs report WER and assert that no request left the machine (AC3).
import {
  BUILTIN_PROVIDERS,
  createModelRegistry,
  createSpeechRegistry,
  isLoopback,
} from '@desiide/models';
import { DesiideConfig } from '@desiide/protocol';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { polishTranscript } from '../polish.ts';
import { percentile, scoreUtterance, summarize } from './score.ts';

const LIVE = process.env['DESIIDE_LIVE'] === '1';
const env = (k: string) => process.env[k] || undefined;
const here = import.meta.dirname;

interface Script {
  vocabulary: { files: string[]; symbols: string[]; words: string[] };
  utterances: Array<{ id: string; say: string; expected: string; identifiers: string[] }>;
}

/** PCM from a 16 kHz mono 16-bit WAV (the format the eval records and the mic sends). */
export function readWavPcm(file: string): Uint8Array {
  const buf = readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE')
    throw new Error(`${file}: not a WAV`);
  let at = 12;
  let fmtOk = false;
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === 'fmt ') {
      const channels = buf.readUInt16LE(at + 10);
      const rate = buf.readUInt32LE(at + 12);
      const bits = buf.readUInt16LE(at + 22);
      if (channels !== 1 || rate !== 16_000 || bits !== 16)
        throw new Error(
          `${file}: need 16 kHz mono 16-bit, got ${rate} Hz ${channels} ch ${bits}-bit`,
        );
      fmtOk = true;
    }
    if (id === 'data') {
      if (!fmtOk) throw new Error(`${file}: data before fmt`);
      return new Uint8Array(
        buf.buffer,
        buf.byteOffset + at + 8,
        Math.min(size, buf.length - at - 8),
      );
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(`${file}: no data chunk`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!LIVE)('VOX-1 live dictation eval', () => {
  it('transcribes + polishes the script', { timeout: 15 * 60_000 }, async () => {
    const script = JSON.parse(readFileSync(join(here, 'script.json'), 'utf8')) as Script;
    const audioDir = env('DESIIDE_VOICE_AUDIO') ?? join(here, 'audio');
    const stt = env('DESIIDE_LIVE_STT') ?? 'deepgram';
    const secrets: Record<string, string | undefined> = {
      'secret:deepgram': env('DESIIDE_LIVE_DEEPGRAM_KEY'),
      'secret:groq': env('DESIIDE_LIVE_GROQ_KEY'),
      'secret:polish': env('DESIIDE_LIVE_POLISH_KEY'),
    };
    const speechModel =
      stt === 'deepgram' || stt === 'none'
        ? {
            id: 'stt',
            kind: 'transcribe',
            provider: 'deepgram',
            model: env('DESIIDE_LIVE_STT_MODEL') ?? 'nova-3',
            apiKey: 'secret:deepgram',
          }
        : stt === 'groq'
          ? {
              id: 'stt',
              kind: 'transcribe',
              provider: 'openai-compatible',
              model: env('DESIIDE_LIVE_STT_MODEL') ?? 'whisper-large-v3-turbo',
              baseUrl: 'https://api.groq.com/openai/v1',
              apiKey: 'secret:groq',
            }
          : {
              id: 'stt',
              kind: 'transcribe',
              provider: 'openai-compatible',
              model: env('DESIIDE_LIVE_STT_MODEL') ?? 'whisper',
              baseUrl: env('DESIIDE_LIVE_STT_URL') ?? 'http://localhost:8000/v1',
            };
    const polishUrl = env('DESIIDE_LIVE_POLISH_URL');
    const polishModel = polishUrl
      ? {
          id: 'polish',
          provider: env('DESIIDE_LIVE_POLISH_PROVIDER') ?? 'openai-compatible',
          model: env('DESIIDE_LIVE_POLISH_MODEL') ?? 'llama-3.1-8b-instant',
          baseUrl: polishUrl,
          ...(secrets['secret:polish'] ? { apiKey: 'secret:polish' } : {}),
        }
      : undefined;
    const config = DesiideConfig.parse({
      models: polishModel ? [polishModel] : [],
      roles: { transcribe: 'stt', ...(polishModel ? { polish: 'polish' } : {}) },
      speechModels: [speechModel],
      voice: { vocabulary: script.vocabulary.words },
    });

    // AC3: in local mode, every request must stay on this machine.
    const outbound: string[] = [];
    const realFetch = globalThis.fetch;
    const watchedFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      outbound.push(url);
      return realFetch(input, init);
    };

    const requestSecret = (ref: string) => Promise.resolve(secrets[ref] ?? null);
    const speech = createSpeechRegistry({ requestSecret, fetch: watchedFetch });
    speech.configure(config);
    const models = createModelRegistry({
      providers: BUILTIN_PROVIDERS,
      requestSecret,
      fetch: watchedFetch,
    });
    models.configure(config);

    const rows: Array<{
      id: string;
      raw: string;
      text: string;
      polished: boolean;
      latencyMs: number;
      seconds: number;
    }> = [];
    for (const u of script.utterances) {
      let raw: string;
      let released: number;
      let seconds = 0;
      if (stt === 'none') {
        raw = u.say;
        released = performance.now();
      } else {
        const file = join(audioDir, `${u.id}.wav`);
        if (!existsSync(file))
          throw new Error(`Missing ${file}. Record the script (see README in eval/).`);
        const pcm = readWavPcm(file);
        seconds = pcm.length / 32_000;
        const session = speech.transcriber().open({
          format: { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1 },
          vocabulary: [
            ...script.vocabulary.words,
            ...script.vocabulary.symbols,
            ...script.vocabulary.files.map((f) => f.split('/').pop() ?? f),
          ],
        });
        const chunk = 3_200; // 100 ms
        for (let i = 0; i < pcm.length; i += chunk) {
          session.push(pcm.slice(i, i + chunk));
          await sleep(100);
        }
        released = performance.now();
        raw = await session.finish(AbortSignal.timeout(30_000));
      }
      let text = raw;
      let polished = false;
      if (polishModel) {
        const out = await polishTranscript(raw, {
          adapter: models.get('polish'),
          vocabulary: script.vocabulary,
          timeoutMs: config.voice.polishTimeoutMs,
          signal: AbortSignal.timeout(30_000),
        });
        if (out.polished) {
          text = out.text;
          polished = true;
        }
      }
      rows.push({
        id: u.id,
        raw,
        text,
        polished,
        latencyMs: Math.round(performance.now() - released),
        seconds,
      });
    }

    const scores = script.utterances.map((u, i) =>
      scoreUtterance(u.id, u.expected, rows[i]?.text ?? '', u.identifiers),
    );
    const summary = summarize(
      scores,
      script.utterances.reduce((n, u) => n + u.identifiers.length, 0),
    );
    const latencies = rows.map((r) => r.latencyMs);
    const report = {
      when: new Date().toISOString(),
      stt: { provider: speechModel.provider, model: speechModel.model, mode: stt },
      polish: polishModel
        ? { model: polishModel.model, url: new URL(polishModel.baseUrl).host }
        : null,
      wer: +summary.wer.toFixed(4),
      identifiers: `${summary.identifierHits}/${summary.identifierTotal}`,
      misses: summary.misses,
      latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
      rows,
    };
    if (existsSync(audioDir))
      writeFileSync(join(audioDir, `report-${stt}.json`), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ ...report, rows: undefined }, null, 2));

    if (stt === 'none') {
      // Polish-only: report, no pass bar (the bars are for the whole pipeline).
    } else if (stt === 'local') {
      const external = outbound.filter((u) => !isLoopback(u));
      expect(external, 'AC3: nothing leaves the machine').toEqual([]);
    } else {
      expect(summary.wer, 'AC1: WER ≤ 5 %').toBeLessThanOrEqual(0.05);
      expect(summary.misses, 'AC1: identifiers exact').toEqual([]);
      expect(report.latencyMs.p50, 'AC2: p50 ≤ 1.0 s').toBeLessThanOrEqual(1_000);
      expect(report.latencyMs.p95, 'AC2: p95 ≤ 1.8 s').toBeLessThanOrEqual(1_800);
    }
  });
});
