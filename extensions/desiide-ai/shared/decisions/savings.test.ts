import { describe, expect, it } from 'vitest';
import {
  computeSavings,
  formatUsd,
  jevStatus,
  savingsLine,
  type PricedModel,
  type UsageEntry,
} from './savings.ts';

const strong: PricedModel = {
  id: 'claude',
  locality: 'cloud',
  costPerMTok: { input: 3, output: 15 },
};
const local: PricedModel = { id: 'qwen', locality: 'local' };
const cheapCloud: PricedModel = {
  id: 'mini',
  locality: 'cloud',
  costPerMTok: { input: 0.15, output: 0.6 },
};
const unpricedCloud: PricedModel = { id: 'mystery', locality: 'cloud' };

const use = (
  taskId: string,
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  costUsd?: number,
): UsageEntry => ({
  taskId,
  modelId,
  inputTokens,
  outputTokens,
  ...(costUsd === undefined ? {} : { costUsd }),
});

describe('computeSavings (AC3)', () => {
  it('is hidden when no model has a price', () => {
    expect(
      computeSavings([use('t1', 'qwen', 1000, 100)], [local, unpricedCloud], 'mystery'),
    ).toBeUndefined();
  });

  it('local turns cost nothing; the baseline prices the same tokens at the strong model', () => {
    // 1M in + 100k out on the strong model = 3 + 1.5 = $4.50.
    const s = computeSavings([use('t1', 'qwen', 1_000_000, 100_000)], [local, strong], 'claude');
    expect(s).toEqual({
      localTasks: 1,
      cloudTasks: 0,
      complete: true,
      savedUsd: 4.5,
      spentUsd: 0,
      baselineUsd: 4.5,
    });
  });

  it("uses the orchestrator's costUsd when given, and the config price otherwise", () => {
    const s = computeSavings(
      [
        use('t1', 'mini', 1_000_000, 0, 0.2), // reported (wins over the 0.15 config price)
        use('t2', 'mini', 0, 1_000_000), // computed: $0.60
        use('t3', 'claude', 100_000, 10_000), // strong itself: spent = baseline
      ],
      [cheapCloud, strong],
      'claude',
    );
    const baseline = 3 + 15 + (0.3 + 0.15);
    const spent = 0.2 + 0.6 + 0.45;
    expect(s?.complete).toBe(true);
    expect(s?.baselineUsd).toBeCloseTo(baseline, 10);
    expect(s?.spentUsd).toBeCloseTo(spent, 10);
    expect(s?.savedUsd).toBeCloseTo(baseline - spent, 10);
    expect(s).toMatchObject({ localTasks: 0, cloudTasks: 3 });
  });

  it('a cascade that escalated counts as a cloud task', () => {
    const s = computeSavings(
      [use('t1', 'qwen', 10, 10), use('t1', 'claude', 10, 10), use('t2', 'qwen', 10, 10)],
      [local, strong],
      'claude',
    );
    expect(s).toMatchObject({ localTasks: 1, cloudTasks: 1, complete: true });
  });

  it('shows "—" when a cloud turn has no price', () => {
    const s = computeSavings(
      [use('t1', 'mystery', 10, 10), use('t1', 'qwen', 10, 10)],
      [local, unpricedCloud, strong],
      'claude',
    );
    expect(s).toMatchObject({ complete: false, missing: 'No price for mystery.' });
    expect(s?.savedUsd).toBeUndefined();
    expect(s && savingsLine(s)).toBe('— saved');
  });

  it('a model removed from settings counts as unpriced cloud', () => {
    const s = computeSavings([use('t1', 'gone', 10, 10)], [strong], 'claude');
    expect(s).toMatchObject({ complete: false, cloudTasks: 1, localTasks: 0 });
  });

  it('shows "—" without a priced strong model to compare against', () => {
    expect(computeSavings([use('t1', 'mini', 10, 10)], [cheapCloud], undefined)).toMatchObject({
      complete: false,
      missing: 'No strong model is set, so there is no baseline to compare.',
    });
    expect(computeSavings([use('t1', 'mini', 10, 10)], [cheapCloud, local], 'qwen')).toMatchObject({
      complete: false,
      missing: expect.stringContaining('(qwen) has no price'),
    });
  });

  it('an empty session is complete and saved nothing', () => {
    expect(computeSavings([], [strong], 'claude')).toEqual({
      localTasks: 0,
      cloudTasks: 0,
      complete: true,
      savedUsd: 0,
      spentUsd: 0,
      baselineUsd: 0,
    });
  });

  it('a negative saving is shown honestly', () => {
    const s = { localTasks: 0, cloudTasks: 1, complete: true, savedUsd: -0.03 };
    expect(savingsLine(s)).toBe('$0.03 over strong-only');
  });
});

describe('formatUsd', () => {
  it.each([
    [0, '$0.00'],
    [0.004, '<$0.01'],
    [0.42, '$0.42'],
    [12.345, '$12.35'],
    [1234.5, '$1,235'],
  ])('%s → %s', (v, s) => expect(formatUsd(v)).toBe(s));
});

describe('jevStatus', () => {
  it('off unless enabled with an endpoint', () => {
    expect(jevStatus({ enabled: false, endpoint: 'https://j' }, ['jev'])).toBe('off');
    expect(jevStatus({ enabled: true }, ['jev'])).toBe('off');
  });
  it('configured, connected or degraded from the latest session decision', () => {
    const on = { enabled: true, endpoint: 'https://j' };
    expect(jevStatus(on, [])).toBe('configured');
    expect(jevStatus(on, ['jev', 'rules'])).toBe('connected');
    expect(jevStatus(on, ['rules', 'jev'])).toBe('degraded');
  });
});
