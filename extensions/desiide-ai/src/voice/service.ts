import type { ParamsInputOf, VoiceResult, VoiceVocabulary } from '@desiide/protocol';
import type { PromptChip } from '../../shared/prompt.ts';
import type { MicProblem, VoiceSetup, VoiceToWebview } from '../../shared/voice/model.ts';
import type * as z from 'zod';
import type { Logger } from '../log.ts';
import { fileChip } from '../prompt/chips.ts';

type ToWebview = z.infer<(typeof VoiceToWebview)[number]>;

export interface VoiceRpc {
  start(params: ParamsInputOf<'voice.start'>): Promise<unknown>;
  audio(params: ParamsInputOf<'voice.audio'>): Promise<unknown>;
  stop(sessionId: string): Promise<VoiceResult>;
  cancel(sessionId: string): Promise<unknown>;
}

export interface VoiceServiceDeps {
  rpc: VoiceRpc;
  /** Names only: open editors' paths and the active editor's symbols. Never contents. */
  vocabulary(): Promise<VoiceVocabulary>;
  /** A file's size if it exists in the workspace, else undefined. */
  fileSize(path: string): Promise<number | undefined>;
  setup(): VoiceSetup;
  post(message: ToWebview): void;
  log: Logger;
}

interface Session {
  /** Every RPC of the session, chained so audio reaches the orchestrator after `voice.start`, in order. */
  chain: Promise<void>;
  failed: boolean;
}

const MENTION = /(^|[\s(])@([\w.-]+(?:\/[\w.@-]+)*\.[\w]+|[\w.-]+(?:\/[\w.@-]+)+)/g;

/**
 * Pulls `@path` mentions the polish pass wrote out of the text. Each one that names a real file
 * becomes a chip, and the text keeps just the file name, so it still reads naturally. Mentions of
 * files that don't exist stay as plain text without the `@`.
 */
export async function extractMentions(
  text: string,
  fileSize: (path: string) => Promise<number | undefined>,
): Promise<{ text: string; chips: PromptChip[] }> {
  const found = [...text.matchAll(MENTION)].map((m) => m[2] ?? '');
  const sizes = new Map<string, number | undefined | 'missing'>();
  for (const path of new Set(found)) {
    const size = await fileSize(path).catch(() => undefined);
    sizes.set(path, size === undefined ? 'missing' : size);
  }
  const chips: PromptChip[] = [];
  for (const [path, size] of sizes) {
    if (size === 'missing') continue;
    const chip = fileChip(path, size);
    if (chip.ok) chips.push(chip.chip);
  }
  const out = text.replace(MENTION, (_all, lead: string, path: string) => {
    const size = sizes.get(path);
    if (size === 'missing' || size === undefined) return `${lead}${path}`;
    return `${lead}${path.split('/').pop() ?? path}`;
  });
  return { text: out, chips: chips.slice(0, 20) };
}

interface RpcErrorShape {
  message?: unknown;
  data?: { kind?: unknown; hint?: unknown };
}

/** The orchestrator's actionable error (message + hint), and whether "Set up voice" fixes it. */
export function voiceError(err: unknown): { message: string; hint?: string; setup: boolean } {
  const e = (typeof err === 'object' && err !== null ? err : {}) as RpcErrorShape;
  const message = typeof e.message === 'string' && e.message ? e.message : String(err);
  const hint = typeof e.data?.hint === 'string' ? e.data.hint : undefined;
  const setup =
    (hint ?? '').includes('Settings → Voice') || /speech-to-text model|voice model/i.test(message);
  return { message, ...(hint ? { hint } : {}), setup };
}

const MIC_LOG: Record<MicProblem, string> = {
  denied: 'microphone permission denied',
  no_device: 'no microphone',
  unsupported: 'microphone not available in this window (needs the Desiide app)',
  busy: 'microphone busy',
  other: 'microphone failed',
};

/**
 * Host side of dictation (VOX-1), free of `vscode` so it's unit-tested. Audio passes straight
 * through to the orchestrator: nothing is buffered here beyond the in-flight request, nothing is
 * logged or written.
 */
export class VoiceService {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly deps: VoiceServiceDeps) {}

  start(sessionId: string): void {
    for (const id of [...this.sessions.keys()]) if (id !== sessionId) this.cancel(id);
    const session: Session = { chain: Promise.resolve(), failed: false };
    this.sessions.set(sessionId, session);
    session.chain = (async () => {
      const vocabulary = await this.deps.vocabulary().catch(() => ({ files: [], symbols: [] }));
      await this.deps.rpc.start({
        sessionId,
        format: { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1 },
        vocabulary,
      });
    })().catch((err: unknown) => this.fail(sessionId, err));
  }

  audio(sessionId: string, seq: number, data: string): void {
    const s = this.sessions.get(sessionId);
    if (!s || s.failed) return;
    s.chain = s.chain.then(async () => {
      if (s.failed) return;
      await this.deps.rpc
        .audio({ sessionId, seq, data })
        .catch((err: unknown) => this.fail(sessionId, err));
    });
  }

  stop(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return Promise.resolve();
    s.chain = s.chain.then(async () => {
      this.sessions.delete(sessionId);
      if (s.failed) return;
      try {
        const result = await this.deps.rpc.stop(sessionId);
        const { text, chips } = await extractMentions(result.text, this.deps.fileSize);
        this.deps.post({ type: 'voice.result', sessionId, result, text, chips });
      } catch (err) {
        this.fail(sessionId, err);
      }
    });
    return s.chain;
  }

  cancel(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.sessions.delete(sessionId);
    s.failed = true;
    void this.deps.rpc.cancel(sessionId).catch(() => undefined);
  }

  micProblem(problem: MicProblem, detail?: string): void {
    this.deps.log.warn(`Voice: ${MIC_LOG[problem]}${detail ? ` (${detail.slice(0, 120)})` : ''}`);
  }

  setup(): VoiceSetup {
    return this.deps.setup();
  }

  /** Sessions in flight (tests). */
  get active(): number {
    return this.sessions.size;
  }

  private fail(sessionId: string, err: unknown): void {
    const s = this.sessions.get(sessionId);
    if (s?.failed) return;
    if (s) s.failed = true;
    this.sessions.delete(sessionId);
    void this.deps.rpc.cancel(sessionId).catch(() => undefined);
    const e = voiceError(err);
    this.deps.log.warn(`Voice: ${e.message}`);
    this.deps.post({
      type: 'voice.error',
      sessionId,
      message: e.message,
      ...(e.hint ? { hint: e.hint } : {}),
      action: e.setup ? 'setup' : 'retry',
    });
  }
}
