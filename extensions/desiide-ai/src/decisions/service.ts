import { describeReason, resolveThresholds } from '@desiide/jev';
import { inferLocality } from '@desiide/models/locality';
import type {
  ClientMethods,
  DecisionRecord,
  DesiideConfig,
  TaskEvent,
  TaskSummary,
} from '@desiide/protocol';
import type * as z from 'zod';
import {
  MAX_DECISIONS,
  type DecisionsState,
  type DecisionTask,
  type ExtensionToWebviewDecisions,
  type ReplayView,
} from '../../shared/decisions/model.ts';
import { computeSavings, jevStatus, type UsageEntry } from '../../shared/decisions/savings.ts';

type ListParams = z.input<(typeof ClientMethods)['decisions.list']['params']>;
type ListResult = z.infer<(typeof ClientMethods)['decisions.list']['result']>;
type ReplayResult = z.infer<(typeof ClientMethods)['decisions.replay']['result']>;

/** What the service needs from the orchestrator. */
export interface DecisionsRpc {
  list(params: ListParams): Promise<ListResult>;
  replay(id: string): Promise<ReplayResult>;
}

export interface DecisionsServiceDeps {
  rpc: DecisionsRpc;
  config(): DesiideConfig;
  post(message: ExtensionToWebviewDecisions): void;
  /** Defaults to JEV-2's `describeReason`. */
  describe?: (label: string) => string;
}

const PAGE = 100;
/** Usage entries kept for the savings meter (one per model turn; plenty for a session). */
const MAX_USAGE = 20_000;
const TITLE_CHARS = 80;

function errorText(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  return m.length > 300 ? `${m.slice(0, 299)}…` : m;
}

function byNewest(a: DecisionRecord, b: DecisionRecord): number {
  return a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0;
}

/**
 * Host side of the Decisions view (UI-5), free of `vscode` so it's unit-tested. It merges the log
 * (`decisions.list`, paged) with this session's live `decision_made` events, keeps this session's
 * `usage` for the savings meter, and answers replays. `state()` is everything the view renders.
 */
export class DecisionsService {
  private readonly records = new Map<string, DecisionRecord>();
  private readonly titles = new Map<string, string>();
  /** Engines of this session's decisions, newest first (Jev status). */
  private readonly sessionEngines: ('jev' | 'rules')[] = [];
  private readonly usage: UsageEntry[] = [];
  private cursor: string | undefined;
  private loaded = false;
  private loading: Promise<void> | undefined;
  private error: string | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly describe: (label: string) => string;

  constructor(private readonly deps: DecisionsServiceDeps) {
    this.describe = deps.describe ?? describeReason;
  }

  onChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  onEvent(event: TaskEvent): void {
    if (event.type === 'decision_made') {
      this.add([event.decision]);
      this.sessionEngines.unshift(event.decision.engine);
      this.sessionEngines.length = Math.min(this.sessionEngines.length, 50);
      this.changed();
    } else if (event.type === 'usage') {
      this.usage.push({
        taskId: event.taskId,
        modelId: event.modelId,
        inputTokens: event.usage.inputTokens,
        outputTokens: event.usage.outputTokens,
        ...(event.usage.costUsd === undefined ? {} : { costUsd: event.usage.costUsd }),
      });
      if (this.usage.length > MAX_USAGE) this.usage.splice(0, this.usage.length - MAX_USAGE);
      this.changed();
    }
  }

  /** A task was created (its instruction titles it in the task filter). */
  onTask(task: Pick<TaskSummary, 'id' | 'instruction'>): void {
    const t = task.instruction.replace(/\s+/g, ' ').trim();
    this.titles.set(task.id, t.length > TITLE_CHARS ? `${t.slice(0, TITLE_CHARS - 1)}…` : t);
    this.changed();
  }

  /** The first page of the log. Idempotent; call again after a failure to retry. */
  load(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    this.loading ??= this.fetch(undefined).finally(() => (this.loading = undefined));
    return this.loading;
  }

  /** The next page of older decisions. */
  async more(): Promise<void> {
    if (this.loading) return this.loading;
    if (!this.loaded) return this.load();
    if (!this.cursor) return;
    this.loading = this.fetch(this.cursor).finally(() => (this.loading = undefined));
    return this.loading;
  }

  private async fetch(cursor: string | undefined): Promise<void> {
    try {
      const page = await this.deps.rpc.list({ limit: PAGE, ...(cursor ? { cursor } : {}) });
      this.add(page.decisions);
      this.cursor = page.nextCursor;
      this.loaded = true;
      this.error = undefined;
    } catch (err) {
      this.error = `Couldn't read the decision log: ${errorText(err)}`;
    }
    this.changed();
  }

  private add(records: readonly DecisionRecord[]): void {
    for (const r of records) this.records.set(r.id, r);
    if (this.records.size <= MAX_DECISIONS) return;
    // Keep the newest; the dropped ones are still in the log, but paging past them would skip
    // records, so stop offering "Show older" (rare: 500+ decisions in one session).
    const keep = new Set(
      [...this.records.values()]
        .sort(byNewest)
        .slice(0, MAX_DECISIONS)
        .map((r) => r.id),
    );
    for (const id of [...this.records.keys()]) if (!keep.has(id)) this.records.delete(id);
    this.cursor = undefined;
  }

  async replay(id: string): Promise<void> {
    try {
      const out = await this.deps.rpc.replay(id);
      const replay: ReplayView = {
        rules: out.rules,
        ...(out.jev ? { jev: out.jev } : {}),
        ...(out.jevError ? { jevError: out.jevError } : {}),
        differs: out.differs,
      };
      this.deps.post({ type: 'decisions.replayed', id, replay });
    } catch (err) {
      this.deps.post({ type: 'decisions.replayed', id, error: `Replay failed: ${errorText(err)}` });
    }
  }

  state(): DecisionsState {
    const config = this.deps.config();
    const records = [...this.records.values()].sort(byNewest);
    const reasons: Record<string, string> = {};
    for (const l of records.flatMap((r) => r.reasons)) reasons[l] ??= this.describe(l);

    const tasks: DecisionTask[] = [];
    const seen = new Set<string>();
    for (const r of records) {
      if (!r.taskId || seen.has(r.taskId)) continue;
      seen.add(r.taskId);
      const title = this.titles.get(r.taskId);
      tasks.push({ id: r.taskId, ...(title ? { title } : {}) });
    }

    const models = config.models.map((m) => ({
      id: m.id,
      locality: inferLocality(m),
      ...(m.costPerMTok ? { costPerMTok: m.costPerMTok } : {}),
    }));
    const savings = computeSavings(this.usage, models, config.roles.strong);
    const { thresholds } = resolveThresholds(config.gating.thresholds);

    return {
      records,
      tasks,
      reasons,
      jev: jevStatus(config.jev, this.sessionEngines),
      ...(savings ? { savings } : {}),
      thresholds: { mode: config.gating.mode, values: { ...thresholds } },
      more: this.cursor !== undefined,
      ...(this.error ? { error: this.error } : {}),
    };
  }
}
