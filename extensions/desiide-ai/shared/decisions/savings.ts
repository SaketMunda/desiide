import type { CostPerMTok, ModelLocality } from '@desiide/protocol';
import type { JevStatusKind, Savings } from './model.ts';

/** One `usage` event (COR-5: one per model turn). */
export interface UsageEntry {
  taskId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  /** The orchestrator's estimate from the model's `costPerMTok`; absent when it has none. */
  costUsd?: number;
}

/** A configured model, as far as pricing goes. */
export interface PricedModel {
  id: string;
  locality: ModelLocality;
  costPerMTok?: CostPerMTok;
}

const priceOf = (p: CostPerMTok, inputTokens: number, outputTokens: number): number =>
  (inputTokens * p.input + outputTokens * p.output) / 1_000_000;

/**
 * Estimated money saved this session by routing, against a baseline where every turn ran on the
 * `strong` role's model. Same tokens, strong-model prices: a rough but honest yardstick (the strong
 * model might have used fewer turns; the UI labels the figure an estimate).
 *
 * - `undefined` (meter hidden): no model has a price, so there's nothing to estimate.
 * - `complete: false` ("—"): there's no priced strong model to compare against, or some turn ran
 *   on a cloud model whose cost is unknown. A local model with no price counts as free.
 * - Task counts: a task is local when every model it used is local; one cloud turn makes it cloud.
 *   Unknown models count as cloud (ADR-017: never claim local wrongly).
 */
export function computeSavings(
  usage: readonly UsageEntry[],
  models: readonly PricedModel[],
  strongId: string | undefined,
): Savings | undefined {
  if (!models.some((m) => m.costPerMTok)) return undefined;
  const byId = new Map(models.map((m) => [m.id, m]));

  const taskLocal = new Map<string, boolean>();
  for (const u of usage) {
    const local = byId.get(u.modelId)?.locality === 'local';
    taskLocal.set(u.taskId, (taskLocal.get(u.taskId) ?? true) && local);
  }
  let localTasks = 0;
  for (const local of taskLocal.values()) if (local) localTasks++;
  const counts = { localTasks, cloudTasks: taskLocal.size - localTasks };

  const strong = strongId ? byId.get(strongId) : undefined;
  if (!strong?.costPerMTok) {
    return {
      ...counts,
      complete: false,
      missing: strong
        ? `The strong model (${strong.id}) has no price, so there's no baseline to compare.`
        : 'No strong model is set, so there is no baseline to compare.',
    };
  }

  let spent = 0;
  let baseline = 0;
  const unpriced = new Set<string>();
  for (const u of usage) {
    baseline += priceOf(strong.costPerMTok, u.inputTokens, u.outputTokens);
    const model = byId.get(u.modelId);
    if (u.costUsd !== undefined) spent += u.costUsd;
    else if (model?.costPerMTok) spent += priceOf(model.costPerMTok, u.inputTokens, u.outputTokens);
    else if (model?.locality === 'local') spent += 0;
    else unpriced.add(u.modelId);
  }
  if (unpriced.size > 0) {
    return {
      ...counts,
      complete: false,
      missing: `No price for ${[...unpriced].sort().join(', ')}.`,
    };
  }
  return {
    ...counts,
    complete: true,
    savedUsd: baseline - spent,
    spentUsd: spent,
    baselineUsd: baseline,
  };
}

/** "$0.42", "<$0.01", "$12" — small amounts stay readable. */
export function formatUsd(amount: number): string {
  const a = Math.abs(amount);
  if (a === 0) return '$0.00';
  if (a < 0.01) return '<$0.01';
  if (a < 100) return `$${a.toFixed(2)}`;
  return `$${Math.round(a).toLocaleString('en-US')}`;
}

/** The meter's money line. "—" when the data is incomplete. */
export function savingsLine(s: Savings): string {
  if (!s.complete || s.savedUsd === undefined) return '— saved';
  if (s.savedUsd < 0) return `${formatUsd(s.savedUsd)} over strong-only`;
  return `~${formatUsd(s.savedUsd)} saved`;
}

/**
 * Jev's status from the settings and this session's decisions (newest first). There's no live
 * health signal over RPC yet, so "connected" means the latest decision came from Jev.
 */
export function jevStatus(
  jev: { enabled: boolean; endpoint?: string | undefined },
  sessionEngines: readonly ('jev' | 'rules')[],
): JevStatusKind {
  if (!jev.enabled || !jev.endpoint) return 'off';
  const latest = sessionEngines[0];
  if (latest === undefined) return 'configured';
  return latest === 'jev' ? 'connected' : 'degraded';
}
