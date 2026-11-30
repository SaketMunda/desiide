import type { DecisionRecord, JevResult, PolicyOutcome } from '@desiide/protocol';
import type { DecisionGroup } from '../../shared/decisions/logic.ts';
import { questionText } from '../../shared/decisions/logic.ts';
import type { EngineRun, ReplayView } from '../../shared/decisions/model.ts';

/** "just now", "4 min ago", "2 h ago", else a short date. */
export function timeAgo(ts: string, now: number): string {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** A result's decisive value in words: "yes (82%)", "3/4", "local-single". */
export function answerText(result: JevResult): string {
  switch (result.kind) {
    case 'noul':
      return `${result.answer} · ${Math.round(result.pYes * 100)}% yes`;
    case 'score':
      return `${result.score}/4`;
    case 'choice':
      return result.selected;
  }
}

export const OUTCOME_TEXT: Record<PolicyOutcome, string> = {
  auto: 'went ahead',
  confirm: 'asked you',
  block: 'stopped',
};

/**
 * The states sent for one card, each once (routing sends two: workflow_select and cost_route).
 * Exactly the stored `state` objects, nothing added (AC2).
 */
export function statesOf(group: DecisionGroup): Array<{ pack: string; json: string }> {
  const seen = new Set<string>();
  const out: Array<{ pack: string; json: string }> = [];
  for (const r of group.records) {
    if (seen.has(r.stateHash)) continue;
    seen.add(r.stateHash);
    out.push({ pack: r.pack, json: JSON.stringify(r.state, null, 2) });
  }
  return out;
}

export interface ReplayRow {
  label: string;
  stored: string;
  rules: string;
  jev: string | undefined;
  differs: boolean;
}

function decisive(result: JevResult): string {
  switch (result.kind) {
    case 'noul':
      return result.answer;
    case 'score':
      return `${result.score}/4`;
    case 'choice':
      return result.selected;
  }
}

/**
 * Rows for the side-by-side replay: the answer and (for gates) the policy outcome, stored vs rules
 * vs Jev. A row "differs" when the engines that ran don't all agree with the stored record, the
 * same rule JEV-4 uses for `differs` (probabilities are left out: the engines always differ there).
 */
export function replayRows(record: DecisionRecord, replay: ReplayView): ReplayRow[] {
  const runs: EngineRun[] = [replay.rules, ...(replay.jev ? [replay.jev] : [])];
  const row = (
    label: string,
    pick: (r: { result: JevResult; policyOutcome?: PolicyOutcome | undefined }) => string,
  ): ReplayRow => {
    const stored = pick(record);
    const rules = pick(replay.rules);
    const jev = replay.jev ? pick(replay.jev) : undefined;
    return { label, stored, rules, jev, differs: runs.some((r) => pick(r) !== stored) };
  };
  const rows = [row(questionText(record.question), (r) => decisive(r.result))];
  if (record.policyOutcome || runs.some((r) => r.policyOutcome)) {
    rows.push(row('Outcome', (r) => (r.policyOutcome ? OUTCOME_TEXT[r.policyOutcome] : '—')));
  }
  return rows;
}
