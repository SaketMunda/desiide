import type { DecisionRecord } from '@desiide/protocol';
import { describe, expect, it } from 'vitest';
import {
  filterGroups,
  groupContaining,
  groupDecisions,
  headline,
  primaryReason,
  questionText,
} from './logic.ts';

let n = 0;
function rec(p: Partial<DecisionRecord> & Pick<DecisionRecord, 'question'>): DecisionRecord {
  n++;
  return {
    id: `r${n}`,
    taskId: 't1',
    pack: 'risk_gate@1',
    engine: 'rules',
    stateHash: 'h1',
    state: { pack: 'risk_gate@1', actionType: 'run_command', command: 'npm test' },
    result: { kind: 'noul', answer: 'yes', pYes: 0.9 },
    reasons: [],
    latencyMs: 1,
    ts: new Date(Date.UTC(2026, 10, 30, 9, 0, n)).toISOString(),
    ...p,
  };
}
const newestFirst = (...rs: DecisionRecord[]) => [...rs].reverse();

describe('groupDecisions', () => {
  it("joins one gate's questions, newest group first, records oldest first", () => {
    const a = rec({ question: 'safe_now' });
    const b = rec({ question: 'reversible' });
    const c = rec({ question: 'safe_now', stateHash: 'h2' });
    const groups = groupDecisions(newestFirst(a, b, c));
    expect(groups.map((g) => g.records.map((r) => r.id))).toEqual([[c.id], [a.id, b.id]]);
    expect(groups[1]).toMatchObject({ id: a.id, kind: 'gate', ts: b.ts });
  });

  it('the same command twice is two cards', () => {
    const groups = groupDecisions(
      newestFirst(rec({ question: 'safe_now' }), rec({ question: 'safe_now' })),
    );
    expect(groups).toHaveLength(2);
  });

  it('routing spans workflow_select and cost_route; escalation is its own card', () => {
    const route = [
      rec({ question: 'workflow', pack: 'workflow_select@1', stateHash: 'w' }),
      rec({ question: 'complexity', pack: 'workflow_select@1', stateHash: 'w' }),
      rec({ question: 'cheap_success', pack: 'cost_route@1', stateHash: 'c' }),
    ];
    const esc = rec({ question: 'escalate', pack: 'workflow_select@1', stateHash: 'w' });
    const groups = groupDecisions(newestFirst(...route, esc));
    expect(groups.map((g) => g.kind)).toEqual(['escalation', 'route']);
    expect(groups[1]?.records).toHaveLength(3);
  });

  it('different tasks never share a card', () => {
    const groups = groupDecisions(
      newestFirst(rec({ question: 'safe_now' }), rec({ question: 'reversible', taskId: 't2' })),
    );
    expect(groups).toHaveLength(2);
  });

  it('filters by task and finds the card for any of its record ids', () => {
    const a = rec({ question: 'safe_now' });
    const b = rec({ question: 'reversible' });
    const c = rec({ question: 'safe_now', taskId: 't2', stateHash: 'x' });
    const groups = groupDecisions(newestFirst(a, b, c));
    expect(filterGroups(groups, 't2').map((g) => g.id)).toEqual([c.id]);
    expect(filterGroups(groups, 'all')).toHaveLength(2);
    expect(groupContaining(groups, b.id)?.id).toBe(a.id);
    expect(groupContaining(groups, 'nope')).toBeUndefined();
  });
});

describe('headline', () => {
  const reasons = {
    sensitive_file: 'Touches a sensitive file (secrets, keys, credentials)',
    multi_file_edit: 'Edits more than one file',
    'deny_list:rm_rf': 'Blocked: recursive delete of the system, home, or parent directory',
    'policy_override:sensitive_floor':
      'Adjusted by policy: sensitive files are involved, so a stronger model is used',
    'escalated:verification_failed': 'Handed to the stronger model: the checks failed',
  };
  const one = (r: DecisionRecord) => {
    const g = groupDecisions([r])[0];
    if (!g) throw new Error('no group');
    return g;
  };

  it('speaks to the person: their call, in plain words, the command in code', () => {
    expect(
      headline(
        one(
          rec({
            question: 'safe_now',
            policyOutcome: 'confirm',
            reasons: ['multi_file_edit', 'sensitive_file'],
          }),
        ),
        reasons,
      ),
    ).toEqual({
      lead: 'Your call on',
      code: 'npm test',
      tail: ': touches a sensitive file (secrets, keys, credentials).',
      tone: 'needs',
    });
  });

  it('edits read as words, not code; blocked says what was stopped', () => {
    const edit = rec({
      question: 'safe_now',
      policyOutcome: 'block',
      state: { actionType: 'apply_edit', editFileCount: 3 },
      reasons: ['deny_list:rm_rf'],
    });
    expect(headline(one(edit), reasons)).toEqual({
      lead: 'Stopped editing 3 files',
      tail: ': recursive delete of the system, home, or parent directory.',
      tone: 'blocked',
    });
  });

  it('an unknown reason is not spoken, and nothing breaks', () => {
    expect(
      headline(
        one(rec({ question: 'safe_now', policyOutcome: 'auto', reasons: ['brand_new'] })),
        reasons,
      ),
    ).toMatchObject({
      lead: 'Went ahead with',
      tail: '.',
    });
  });

  it('long commands are shortened', () => {
    const h = headline(
      one(rec({ question: 'safe_now', state: { command: 'x'.repeat(200) } })),
      reasons,
    );
    expect(h.code).toHaveLength(80);
  });

  it('routing says where the work went, with a policy reason when one applied', () => {
    const r = rec({
      question: 'workflow',
      pack: 'workflow_select@1',
      workflow: 'cloud-single',
      result: { kind: 'choice', selected: 'local-single', probs: {} },
      reasons: ['policy_override:sensitive_floor'],
    });
    expect(headline(one(r), reasons)).toEqual({
      lead: 'Sent this to the cloud model.',
      tail: ' Why: sensitive files are involved, so a stronger model is used.',
      tone: 'decision',
    });
  });

  it("the person's own pick is credited to them", () => {
    const r = rec({
      question: 'workflow',
      pack: 'workflow_select@1',
      workflow: 'local-single',
      reasons: ['user_override'],
    });
    expect(headline(one(r), reasons)).toMatchObject({
      lead: 'Going with your pick:',
      code: 'local',
    });
  });

  it('escalation names its trigger; a low escalation_need reassures', () => {
    const esc = rec({
      question: 'escalate',
      pack: 'workflow_select@1',
      reasons: ['escalated', 'escalated:verification_failed'],
    });
    expect(headline(one(esc), reasons)).toMatchObject({
      lead: 'Handed this to the stronger model',
      tail: ': the checks failed.',
    });
    const need = rec({
      question: 'escalation_need',
      pack: 'workflow_select@1',
      result: { kind: 'score', score: 1 },
    });
    expect(headline(one(need), reasons)).toMatchObject({
      lead: 'Local model is on it.',
      tail: ' Odds it needs help: 1/4.',
    });
  });

  it('cost_route alone reads its score', () => {
    const r = rec({
      question: 'cheap_success',
      pack: 'cost_route@1',
      result: { kind: 'score', score: 3 },
    });
    expect(headline(one(r), reasons).lead).toBe('Looks like a job for the local model.');
  });
});

describe('primaryReason / questionText', () => {
  it('the deny-list beats everything; unknown labels rank last', () => {
    expect(primaryReason(['jev_uncertain', 'deny_list:x', 'sensitive_file'])).toBe('deny_list:x');
    expect(primaryReason(['mystery', 'read_only_allow'])).toBe('read_only_allow');
    expect(primaryReason([])).toBeUndefined();
  });
  it('known questions read as questions; others are de-snaked', () => {
    expect(questionText('safe_now')).toBe('Safe to run now?');
    expect(questionText('new_thing')).toBe('new thing');
  });
});
