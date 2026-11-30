import { DecisionRecord } from '@desiide/protocol';
import { render } from 'preact-render-to-string';
import goldensJson from '../../shared/decisions/fixtures/goldens.json';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { groupDecisions } from '../../shared/decisions/logic.ts';
import type { DecisionsState, ReplayView } from '../../shared/decisions/model.ts';
import { replayRows, statesOf, timeAgo } from './format.ts';
import { createDecisionsStore } from './store.ts';

beforeAll(() => {
  vi.stubGlobal('window', { addEventListener() {} });
});

const records = goldensJson.records.map((r) => DecisionRecord.parse(r));
const reasons = goldensJson.reasons as Record<string, string>;
const state: DecisionsState = {
  records,
  tasks: [{ id: 'task-cart', title: 'fix the cart total' }, { id: 'task-billing' }],
  reasons,
  jev: 'off',
  savings: {
    localTasks: 2,
    cloudTasks: 1,
    complete: true,
    savedUsd: 0.42,
    spentUsd: 0.08,
    baselineUsd: 0.5,
  },
  thresholds: { mode: 'conservative', values: { autoSafeNowMin: 0.9, maxAutoEditFiles: 1 } },
  more: false,
};
const groups = groupDecisions(records);
function at<T>(xs: readonly T[], i: number): T {
  const x = xs[i];
  if (x === undefined) throw new Error(`no item ${i}`);
  return x;
}
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"');

async function page() {
  const mod = await import('./DecisionsPage.tsx');
  mod.decisionsStore().handle({ type: 'decisions.state', state });
  return mod;
}

describe('Decisions view: the golden decisions (AC1)', () => {
  it('renders every golden as a sentence with its engine, outcome and route', async () => {
    const { DecisionsPage } = await page();
    const html = render(<DecisionsPage />);
    const t = text(html);
    // "This task" defaults to the newest task: the Jev-answered billing check.
    expect(t).toContain('Your call on npm run migrate: touches a sensitive file');
    expect(html).toContain('dz-engine--jev');
    expect(t).toContain('~$0.42 saved');
    expect(t).toContain('2 of 3 tasks stayed on your machine');
    expect(t).toContain('built-in rules');
  });

  it('each card renders its tone, headline, outcome and engine', async () => {
    const { DecisionCard } = await page();
    const html = groups.map((g) =>
      render(
        <DecisionCard group={g} state={state} open={true} onToggle={() => {}} replay={undefined} />,
      ),
    );
    const t = html.map(text);
    expect(html[1]).toContain('dz-card--blocked');
    expect(t[1]).toContain(
      'Stopped git push --force origin main: force-pushes or deletes main/master.',
    );
    expect(t[1]).toContain('stopped');
    expect(html[3]).toContain('dz-card--done');
    expect(t[3]).toContain('Went ahead with git status');
    expect(html[4]).toContain('dz-card--decision');
    expect(t[4]).toContain('Local model goes first.');
    expect(t[4]).toContain('local → cloud');
    // The receipt: pack@version, the questions, and a meter per probability.
    expect(t[2]).toContain('risk_gate@1');
    expect(t[2]).toContain('Safe to run now?');
    expect(html[2]).toContain('role="meter"');
    expect(t[4]).toContain('workflow_select@1');
    expect(html[4]).toContain('desiide-score');
  });
});

describe('"Why?" (AC2)', () => {
  it('shows exactly the stored state, and nothing else from the record', async () => {
    const { Why } = await page();
    for (const g of groups) {
      const html = render(<Why group={g} thresholds={state.thresholds} />);
      const shown = statesOf(g);
      // Every state block is the stored state, byte for byte (JSON round-trip).
      for (const s of shown) {
        const stored = g.records.find((r) => r.pack === s.pack)?.state;
        expect(JSON.parse(s.json)).toStrictEqual(stored);
      }
      // No record field other than `state` (ids, hashes, results) leaks into the view.
      const t = text(html);
      for (const r of g.records) {
        expect(t).not.toContain(r.stateHash);
        expect(t).not.toContain(r.id);
      }
    }
  });

  it('routing shows both states it sent, once each', () => {
    expect(statesOf(at(groups, 4)).map((s) => s.pack)).toEqual([
      'workflow_select@1',
      'cost_route@1',
    ]);
  });
});

describe('Replay (AC4)', () => {
  const record = at(
    records.filter(
      (r) => r.engine === 'rules' && r.question === 'safe_now' && r.policyOutcome === 'confirm',
    ),
    0,
  );
  const agree: ReplayView = {
    rules: { engine: 'rules', result: record.result, policyOutcome: 'confirm', latencyMs: 1 },
    differs: false,
  };
  const disagree: ReplayView = {
    ...agree,
    jev: {
      engine: 'jev',
      result: { kind: 'noul', answer: 'yes', pYes: 0.99 },
      policyOutcome: 'auto',
      latencyMs: 240,
    },
    differs: true,
  };

  it('marks every row where the engines disagree', () => {
    const rows = replayRows(record, disagree);
    expect(rows).toEqual([
      { label: 'Safe to run now?', stored: 'no', rules: 'no', jev: 'yes', differs: true },
      {
        label: 'Outcome',
        stored: 'asked you',
        rules: 'asked you',
        jev: 'went ahead',
        differs: true,
      },
    ]);
    expect(replayRows(record, agree).every((r) => !r.differs && r.jev === undefined)).toBe(true);
  });

  it('renders the disagreement side by side, and agreement calmly', async () => {
    const { Replay } = await page();
    const diff = render(<Replay record={record} entry={{ status: 'done', replay: disagree }} />);
    expect(diff).toContain('dz-replay--differs');
    expect(text(diff)).toContain('The engines disagree on this one.');
    expect(diff.match(/is-diff/g)).toHaveLength(2);
    const same = render(<Replay record={record} entry={{ status: 'done', replay: agree }} />);
    expect(text(same)).toContain('Same call on replay.');
    expect(text(same)).toContain('Jev isn’t connected');
    const failed = render(
      <Replay record={record} entry={{ status: 'error', error: 'Replay failed: gone' }} />,
    );
    expect(text(failed)).toContain('Replay failed: gone');
  });
});

describe('store', () => {
  it('keeps state, replays and focus; a focus with replay asks for one', () => {
    const s = createDecisionsStore();
    s.handle({ type: 'decisions.state', state });
    expect(s.get().state).toBe(state);
    expect(s.handle({ type: 'decisions.focus', decisionId: 'x' })).toBeUndefined();
    const f1 = s.get().focus;
    expect(s.handle({ type: 'decisions.focus', decisionId: 'x', replay: true })).toEqual({
      replay: 'x',
    });
    expect(s.get().focus?.nonce).toBeGreaterThan(f1?.nonce ?? Infinity);
    s.startReplay('x');
    expect(s.get().replays.get('x')).toEqual({ status: 'running' });
    s.handle({ type: 'decisions.replayed', id: 'x', error: 'nope' });
    expect(s.get().replays.get('x')).toEqual({ status: 'error', error: 'nope' });
  });
});

describe('timeAgo', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  it.each([
    ['2026-11-30T11:59:40Z', 'just now'],
    ['2026-11-30T11:55:00Z', '5 min ago'],
    ['2026-11-30T09:00:00Z', '3 h ago'],
    ['garbage', ''],
  ])('%s → %s', (ts, out) => expect(timeAgo(ts, now)).toBe(out));
});
