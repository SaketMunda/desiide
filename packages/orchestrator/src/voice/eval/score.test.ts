import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeWords, percentile, scoreUtterance, summarize, wordEdits } from './score.ts';

describe('dictation eval scoring', () => {
  it('normalizes case and punctuation but keeps names whole', () => {
    expect(normalizeWords('Fix the cartTotal in @src/cart/total.ts. Then bump to 1.2.0!')).toEqual([
      'fix',
      'the',
      'carttotal',
      'in',
      '@src/cart/total.ts',
      'then',
      'bump',
      'to',
      '1.2.0',
    ]);
    expect(normalizeWords("Rename user_id; don't stop.")).toEqual([
      'rename',
      'user_id',
      "don't",
      'stop',
    ]);
  });

  it('counts word edits (Levenshtein on words)', () => {
    expect(wordEdits(['a', 'b', 'c'], ['a', 'b', 'c'])).toBe(0);
    expect(wordEdits(['a', 'b', 'c'], ['a', 'x', 'c'])).toBe(1);
    expect(wordEdits(['a', 'b', 'c'], ['a', 'c'])).toBe(1);
    expect(wordEdits(['a', 'b'], ['a', 'b', 'c', 'd'])).toBe(2);
    expect(wordEdits([], ['a'])).toBe(1);
  });

  it('scores an utterance and finds missing identifiers verbatim', () => {
    const s = scoreUtterance(
      '01',
      'Fix the rounding bug in cartTotal.',
      'Fix the rounding bug in cart total.',
      ['cartTotal'],
    );
    expect(s).toEqual({ id: '01', edits: 2, refWords: 6, missing: ['cartTotal'] });
  });

  it('summarizes corpus WER and identifier hits', () => {
    const scores = [
      { id: '01', edits: 1, refWords: 10, missing: [] },
      { id: '02', edits: 0, refWords: 10, missing: ['userId'] },
    ];
    expect(summarize(scores, 3)).toEqual({
      wer: 0.05,
      identifierHits: 2,
      identifierTotal: 3,
      misses: [{ id: '02', missing: ['userId'] }],
    });
  });

  it('nearest-rank percentiles', () => {
    const xs = [900, 100, 300, 500, 700];
    expect(percentile(xs, 50)).toBe(500);
    expect(percentile(xs, 95)).toBe(900);
    expect(percentile([], 50)).toBe(0);
  });

  it('the script is well formed: 20 utterances, and every expected text contains its identifiers', () => {
    const script = JSON.parse(readFileSync(join(import.meta.dirname, 'script.json'), 'utf8')) as {
      utterances: Array<{ id: string; expected: string; identifiers: string[] }>;
    };
    expect(script.utterances).toHaveLength(20);
    expect(new Set(script.utterances.map((u) => u.id)).size).toBe(20);
    for (const u of script.utterances)
      for (const x of u.identifiers) expect(u.expected).toContain(x);
    // A perfect run scores 0 % WER and all identifiers.
    const scores = script.utterances.map((u) =>
      scoreUtterance(u.id, u.expected, u.expected, u.identifiers),
    );
    expect(
      summarize(
        scores,
        script.utterances.reduce((n, u) => n + u.identifiers.length, 0),
      ),
    ).toMatchObject({ wer: 0, misses: [] });
  });
});
