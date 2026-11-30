import {
  DEFAULT_THRESHOLDS,
  createRuleJevEngine,
  decideWorkflow,
  describeReason,
  evaluateRiskState,
  type JevEngine,
} from '@desiide/jev';
import {
  exampleCostRouteState,
  exampleRiskGateState,
  exampleWorkflowSelectState,
  riskGateDenyListedState,
  riskGateReadOnlyState,
} from '@desiide/protocol/fixtures';
import type { DecisionRecord } from '@desiide/protocol';

/**
 * The golden decisions UI-5 renders (AC1): JEV-2's three example states (workflow_select +
 * cost_route routing, the risk_gate migration) decided by the real rules engine, plus JEV-2's
 * read-only and deny-listed gates, and the migration once more as an overconfident Jev answers it
 * (so the Jev badge shows). Written to `shared/decisions/fixtures/goldens.json`, which the webview
 * harness loads; `goldens.test.ts` fails when the file is stale.
 */

/** A Jev that says yes to everything at 0.99 (JEV-2's AC1 adversary). */
function overconfidentJev(): JevEngine {
  return {
    kind: 'jev',
    noul: () =>
      Promise.resolve({
        engine: 'jev',
        result: { kind: 'noul', answer: 'yes', pYes: 0.99 },
        rationale: [],
        latencyMs: 212,
      }),
    score: () =>
      Promise.resolve({
        engine: 'jev',
        result: { kind: 'score', score: 4 },
        rationale: [],
        latencyMs: 180,
      }),
    choice: (req) =>
      Promise.resolve({
        engine: 'jev',
        result: { kind: 'choice', selected: req.options?.[0] ?? 'local-single', probs: {} },
        rationale: [],
        latencyMs: 190,
      }),
  };
}

export interface Goldens {
  /** Newest first, as the Decisions view keeps them. */
  records: DecisionRecord[];
  reasons: Record<string, string>;
}

export async function buildGoldens(): Promise<Goldens> {
  const out: DecisionRecord[] = [];
  let n = 0;
  // Fixed ids and clock so the file is stable; one second apart, in the order they're made.
  const base = Date.parse('2026-11-30T09:00:00.000Z');
  const now = () => base + n * 1000;
  const newId = () => `golden-${String(++n).padStart(2, '0')}`;
  const onDecision = (r: DecisionRecord) => out.push(r);
  const rules = createRuleJevEngine();
  const settings = { mode: 'conservative' as const, thresholds: { ...DEFAULT_THRESHOLDS } };

  await decideWorkflow(
    {
      task: { id: 'task-cart', preference: exampleCostRouteState.userCostBias },
      workflowState: exampleWorkflowSelectState,
      costState: exampleCostRouteState,
    },
    { engine: rules, newId, now, onDecision },
  );
  for (const state of [riskGateReadOnlyState, exampleRiskGateState, riskGateDenyListedState]) {
    await evaluateRiskState(state, {
      engine: rules,
      settings,
      taskId: 'task-cart',
      newId,
      now,
      onDecision,
    });
  }
  await evaluateRiskState(exampleRiskGateState, {
    engine: overconfidentJev(),
    settings,
    taskId: 'task-billing',
    newId,
    now,
    onDecision,
  });

  // Rules answer in microseconds; give the receipt a realistic, stable latency.
  const records = out.map((r) => (r.engine === 'rules' ? { ...r, latencyMs: 2 } : r)).reverse();
  const reasons: Record<string, string> = {};
  for (const l of records.flatMap((r) => r.reasons)) reasons[l] = describeReason(l);
  return { records, reasons };
}
