import { DesiideConfig, type DecisionRecord, type TaskEvent } from '@desiide/protocol';
import { describe, expect, it } from 'vitest';
import type { ExtensionToWebviewDecisions } from '../../shared/decisions/model.ts';
import { DecisionsService, type DecisionsRpc } from './service.ts';

let n = 0;
function rec(p: Partial<DecisionRecord> = {}): DecisionRecord {
  n++;
  return {
    id: `d${n}`,
    taskId: 't1',
    pack: 'risk_gate@1',
    question: 'safe_now',
    engine: 'rules',
    stateHash: `h${n}`,
    state: { pack: 'risk_gate@1', actionType: 'run_command', command: 'npm test' },
    result: { kind: 'noul', answer: 'yes', pYes: 0.9 },
    policyOutcome: 'auto',
    reasons: ['read_only_allow'],
    latencyMs: 1,
    ts: new Date(Date.UTC(2026, 10, 30, 9, 0, n)).toISOString(),
    ...p,
  };
}

const ev = (e: Record<string, unknown>): TaskEvent =>
  ({ taskId: 't1', seq: n++, ts: '2026-11-30T10:00:00.000Z', ...e }) as TaskEvent;

class FakeRpc implements DecisionsRpc {
  pages: Array<{ decisions: DecisionRecord[]; nextCursor?: string }> = [];
  calls: unknown[] = [];
  fail: Error | undefined;
  replayed: Awaited<ReturnType<DecisionsRpc['replay']>> | undefined;
  list(params: Parameters<DecisionsRpc['list']>[0]) {
    this.calls.push(params);
    if (this.fail) return Promise.reject(this.fail);
    return Promise.resolve(this.pages.shift() ?? { decisions: [] });
  }
  replay(id: string) {
    if (!this.replayed) return Promise.reject(new Error(`Unknown decision ${id}`));
    return Promise.resolve(this.replayed);
  }
}

function setup(config: Partial<DesiideConfig> = {}) {
  const rpc = new FakeRpc();
  const posted: ExtensionToWebviewDecisions[] = [];
  const service = new DecisionsService({
    rpc,
    config: () => DesiideConfig.parse(config),
    post: (m) => posted.push(m),
  });
  let changes = 0;
  service.onChange(() => changes++);
  return { rpc, posted, service, changes: () => changes };
}

describe('DecisionsService', () => {
  it('merges the log with live decisions, newest first, without duplicates', async () => {
    const { rpc, service } = setup();
    const old = rec();
    const both = rec();
    rpc.pages.push({ decisions: [both, old], nextCursor: 'c1' });
    await service.load();
    service.onEvent(ev({ type: 'decision_made', decision: both }));
    const live = rec();
    service.onEvent(ev({ type: 'decision_made', decision: live }));
    const s = service.state();
    expect(s.records.map((r) => r.id)).toEqual([live.id, both.id, old.id]);
    expect(s.more).toBe(true);
    expect(s.reasons).toEqual({ read_only_allow: 'Read-only, so it runs without asking' });
  });

  it('pages older decisions with the cursor and stops at the end', async () => {
    const { rpc, service } = setup();
    rpc.pages.push({ decisions: [rec()], nextCursor: 'c1' }, { decisions: [rec()] });
    await service.load();
    await service.load(); // idempotent
    await service.more();
    expect(rpc.calls).toEqual([{ limit: 100 }, { limit: 100, cursor: 'c1' }]);
    expect(service.state().more).toBe(false);
    await service.more();
    expect(rpc.calls).toHaveLength(2);
  });

  it('a log that cannot be read shows an actionable error, and load can retry', async () => {
    const { rpc, service } = setup();
    rpc.fail = new Error('no workspace');
    await service.load();
    expect(service.state().error).toBe("Couldn't read the decision log: no workspace");
    rpc.fail = undefined;
    await service.load();
    expect(service.state().error).toBeUndefined();
  });

  it('AC2: the state carries each record exactly as stored, nothing added', async () => {
    const { rpc, service } = setup();
    const stored = rec({
      state: { pack: 'risk_gate@1', actionType: 'apply_edit', editFileCount: 2 },
    });
    rpc.pages.push({ decisions: [stored] });
    await service.load();
    expect(service.state().records[0]).toStrictEqual(stored);
  });

  it('titles tasks from their instruction, and lists tasks in timeline order', () => {
    const { service } = setup();
    service.onTask({ id: 't1', instruction: '  fix   the\ncart total ' });
    service.onEvent(ev({ type: 'decision_made', decision: rec({ taskId: 't1' }) }));
    service.onEvent(ev({ type: 'decision_made', decision: rec({ taskId: 't2' }) }));
    service.onEvent(ev({ type: 'decision_made', decision: rec({ taskId: null }) }));
    expect(service.state().tasks).toEqual([
      { id: 't2' },
      { id: 't1', title: 'fix the cart total' },
    ]);
  });

  it('savings: hidden without prices, then computed from usage events and the strong role', () => {
    const { service } = setup({
      models: [
        { id: 'qwen', provider: 'ollama', model: 'qwen3.5' },
        {
          id: 'claude',
          provider: 'anthropic',
          model: 'claude-sonnet-5-5',
          costPerMTok: { input: 3, output: 15 },
        },
      ],
      roles: { cheap: 'qwen', strong: 'claude' },
    } as Partial<DesiideConfig>);
    service.onEvent(
      ev({ type: 'usage', modelId: 'qwen', usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
    );
    expect(service.state().savings).toEqual({
      localTasks: 1,
      cloudTasks: 0,
      complete: true,
      savedUsd: 3,
      spentUsd: 0,
      baselineUsd: 3,
    });
    expect(setup().service.state().savings).toBeUndefined();
  });

  it('Jev status follows the settings and the latest live decision', () => {
    const { service } = setup({
      jev: { enabled: true, endpoint: 'https://jev.example.com' },
    } as Partial<DesiideConfig>);
    expect(service.state().jev).toBe('configured');
    service.onEvent(
      ev({
        type: 'decision_made',
        decision: rec({ engine: 'rules', reasons: ['jev_unavailable'] }),
      }),
    );
    expect(service.state().jev).toBe('degraded');
    expect(setup().service.state().jev).toBe('off');
  });

  it('shows the thresholds in force, never looser than the defaults', () => {
    const { service } = setup({
      gating: { mode: 'strict', thresholds: { autoSafeNowMin: 0.95, autoHighRiskMax: 0.9 } },
    } as Partial<DesiideConfig>);
    const t = service.state().thresholds;
    expect(t.mode).toBe('strict');
    expect(t.values['autoSafeNowMin']).toBe(0.95);
    expect(t.values['autoHighRiskMax']).toBe(0.2); // the loosening override is ignored
  });

  it('replay posts the comparison, or an actionable error', async () => {
    const { rpc, posted, service } = setup();
    await service.replay('d1');
    expect(posted.at(-1)).toEqual({
      type: 'decisions.replayed',
      id: 'd1',
      error: 'Replay failed: Unknown decision d1',
    });
    const r = rec();
    rpc.replayed = {
      record: r,
      rules: { engine: 'rules', result: r.result, policyOutcome: 'auto', latencyMs: 1 },
      jev: {
        engine: 'jev',
        result: { kind: 'noul', answer: 'no', pYes: 0.2 },
        policyOutcome: 'confirm',
        latencyMs: 300,
      },
      differs: true,
    };
    await service.replay(r.id);
    expect(posted.at(-1)).toMatchObject({
      type: 'decisions.replayed',
      id: r.id,
      replay: { differs: true, jev: { policyOutcome: 'confirm' } },
    });
  });

  it('keeps at most 500 records and then stops offering older pages', async () => {
    const { rpc, service } = setup();
    rpc.pages.push({ decisions: [], nextCursor: 'c' });
    await service.load();
    for (let i = 0; i < 505; i++) service.onEvent(ev({ type: 'decision_made', decision: rec() }));
    const s = service.state();
    expect(s.records).toHaveLength(500);
    expect(s.more).toBe(false);
  });

  it('notifies on every change', () => {
    const { service, changes } = setup();
    service.onEvent(ev({ type: 'decision_made', decision: rec() }));
    service.onEvent(
      ev({ type: 'usage', modelId: 'x', usage: { inputTokens: 1, outputTokens: 1 } }),
    );
    service.onEvent(ev({ type: 'text_delta', text: 'hi' }));
    expect(changes()).toBe(2);
  });
});
