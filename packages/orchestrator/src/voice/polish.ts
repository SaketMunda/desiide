import { collectTurn, type ModelAdapter } from '@desiide/models';

/**
 * The polish pass (ADR-024): what turns a raw speech-to-text transcript into the text the person
 * meant to type. It only cleans; it never adds intent. Guards below reject an output that grew
 * well past what was said, so a chatty model can't put words in the person's mouth.
 */

export const POLISH_SYSTEM = `You clean up dictated text for a coding tool. The input is a speech-to-text transcript of a person telling an AI coding agent what they want. Rewrite it as the text they meant to type.

Rules:
- Keep their meaning, words and tone. Never add requests, details, steps or explanations they didn't say. Never answer, explain or act on it.
- Remove fillers (um, uh, like, you know, so yeah), false starts and repeated words.
- Apply spoken self-corrections: when they correct themselves ("the cart file, no, the checkout file"), keep only the correction.
- Fix punctuation, capitalization and obvious mishearings. Use the vocabulary to spell code identifiers, file names and project words exactly (e.g. "cart total" → cartTotal when they mean that symbol).
- When they clearly mean a file from the vocabulary's file list, write it as @path (e.g. @src/cart/total.ts).
- Spoken code punctuation inside a name becomes the character ("total dot ts" → total.ts, "user underscore id" → user_id).
- Keep their language. Keep lists as lists when they dictate several items.
- If the transcript is empty or only noise, output nothing.

Output only the cleaned text: no quotes, no preamble, no Markdown fences.`;

export interface PolishVocabulary {
  files: readonly string[];
  symbols: readonly string[];
  words: readonly string[];
}

export function polishPrompt(raw: string, v: PolishVocabulary): string {
  const line = (label: string, xs: readonly string[]) =>
    xs.length ? `${label}: ${xs.join(', ')}\n` : '';
  return `Vocabulary (names only)\n${line('Files', v.files)}${line('Symbols', v.symbols)}${line('Words', v.words)}\nTranscript:\n<<<\n${raw}\n>>>`;
}

const PREAMBLE =
  /^(?:here(?:'s| is) (?:the )?(?:cleaned|polished|corrected)[^:\n]*:\s*|cleaned text:\s*)/i;

/** Strips wrappers models add despite the instructions. */
export function cleanOutput(text: string): string {
  let t = text.trim();
  t = t
    .replace(/^```[a-z]*\n?/i, '')
    .replace(/\n?```$/, '')
    .trim();
  t = t.replace(PREAMBLE, '').trim();
  if (t.length >= 2 && /^["“'].*["”']$/s.test(t)) t = t.slice(1, -1).trim();
  return t.replace(/^<<<\s*|\s*>>>$/g, '').trim();
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * True when the output plausibly says the same thing: not much longer than what was said (fillers
 * removed and names joined only ever shrink it). Lets a bit of slack for punctuation-as-words.
 */
export function plausible(raw: string, polished: string): boolean {
  if (!polished) return words(raw) <= 2; // a real utterance must not vanish
  return words(polished) <= Math.ceil(words(raw) * 1.25) + 4;
}

export type PolishOutcome =
  | { polished: true; text: string; ms: number }
  | { polished: false; reason: 'timeout' | 'error' | 'empty'; ms: number };

/** One tool-less chat turn, reasoning off, bounded by `timeoutMs`. Never throws. */
export async function polishTranscript(
  raw: string,
  opts: {
    adapter: ModelAdapter;
    vocabulary: PolishVocabulary;
    timeoutMs: number;
    signal: AbortSignal;
    now?: () => number;
  },
): Promise<PolishOutcome> {
  const now = opts.now ?? Date.now;
  const start = now();
  const elapsed = () => Math.max(0, Math.round(now() - start));
  if (!raw.trim()) return { polished: false, reason: 'empty', ms: 0 };
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = AbortSignal.any([opts.signal, timeout]);
  try {
    const turn = await collectTurn(
      opts.adapter.chat(
        {
          system: POLISH_SYSTEM,
          messages: [{ role: 'user', content: polishPrompt(raw, opts.vocabulary) }],
          maxTokens: Math.min(2_000, Math.ceil(raw.length / 2) + 200),
          temperature: 0,
          reasoning: 'off',
        },
        signal,
      ),
    );
    const text = cleanOutput(turn.text);
    if (!plausible(raw, text)) return { polished: false, reason: 'error', ms: elapsed() };
    return { polished: true, text, ms: elapsed() };
  } catch {
    return { polished: false, reason: timeout.aborted ? 'timeout' : 'error', ms: elapsed() };
  }
}
