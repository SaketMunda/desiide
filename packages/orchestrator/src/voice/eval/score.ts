/**
 * Scoring for the VOX-1 dictation eval (AC1/AC2). Word error rate is computed on normalized words
 * (case and punctuation don't count; `@path` and code names stay single words), so it measures
 * whether the person's words came through, while `identifiers` checks the exact spellings.
 */

/** Lowercase words; punctuation stripped except inside names (`total.ts`, `user_id`, `1.2.0`). */
export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[“”"!?;:,()]/g, ' ')
    .replace(/\.(?=\s|$)/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[.'-]+|[.'-]+$/g, ''))
    .filter(Boolean);
}

/** Levenshtein distance on words: substitutions + deletions + insertions. */
export function wordEdits(ref: readonly string[], hyp: readonly string[]): number {
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    prev = cur;
  }
  return prev[hyp.length] ?? 0;
}

export interface UtteranceScore {
  id: string;
  edits: number;
  refWords: number;
  /** Identifiers missing from the output, verbatim. */
  missing: string[];
}

export function scoreUtterance(
  id: string,
  expected: string,
  actual: string,
  identifiers: readonly string[],
): UtteranceScore {
  const ref = normalizeWords(expected);
  return {
    id,
    edits: wordEdits(ref, normalizeWords(actual)),
    refWords: ref.length,
    missing: identifiers.filter((x) => !actual.includes(x)),
  };
}

export interface EvalSummary {
  /** Corpus WER: total edits ÷ total reference words. */
  wer: number;
  identifierHits: number;
  identifierTotal: number;
  /** Utterances with any missing identifier. */
  misses: Array<{ id: string; missing: string[] }>;
}

export function summarize(scores: readonly UtteranceScore[], identifierTotal: number): EvalSummary {
  const edits = scores.reduce((n, s) => n + s.edits, 0);
  const words = scores.reduce((n, s) => n + s.refWords, 0);
  const missed = scores.reduce((n, s) => n + s.missing.length, 0);
  return {
    wer: words === 0 ? 0 : edits / words,
    identifierHits: identifierTotal - missed,
    identifierTotal,
    misses: scores
      .filter((s) => s.missing.length > 0)
      .map((s) => ({ id: s.id, missing: s.missing })),
  };
}

/** Nearest-rank percentile (p in 0..100) of a list of milliseconds. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}
