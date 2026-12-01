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
- When they clearly mean a file from the vocabulary's file list, write it as @path (e.g. @src/cart/total.ts), also when they say it without its folder or extension ("the readme" → @README.md).
- Speech-to-text often mishears names as ordinary words that sound alike. When a word sounds like a vocabulary word and that fits the sentence, use the vocabulary word ("post grass" → Postgres when Postgres is in the vocabulary).
- Spoken code punctuation inside a name becomes the character ("total dot ts" → total.ts, "user underscore id" → user_id).
- Keep their language. Keep lists as lists when they dictate several items.
- Never drop something they said unless it's a filler or something they took back.
- If the transcript is empty or only noise, output nothing.

Output only the cleaned text: plain text, no quotes, no preamble, no Markdown (no backticks, no fences).

Examples (vocabulary in brackets):
[Symbols: parseQuery, MAX_RETRIES. Files: src/db/query.ts]
Transcript: so um can you make parse query uh handle empty strings in query dot ts
Output: Can you make parseQuery handle empty strings in @src/db/query.ts?
[Symbols: sendEmail]
Transcript: change the timeout to five seconds no make it ten seconds and log when send email fails
Output: Change the timeout to ten seconds and log when sendEmail fails.
[Words: Vercel. Files: README.md]
Transcript: deploy the preview to for sell and add the url to the read me
Output: Deploy the preview to Vercel and add the URL to @README.md.
[Words: Postgres]
Transcript: okay so like basically the post grass migration is failing on my machine can you check why
Output: The Postgres migration is failing on my machine. Can you check why?`;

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
  t = t.replace(/^output:\s*/i, '');
  // Inline code marks around names: the Prompt Box is plain text.
  t = t.replace(/`([^`\n]+)`/g, '$1');
  return t.replace(/^<<<\s*|\s*>>>$/g, '').trim();
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** Words that carry no content: fillers, and the words people use to take something back. */
const FILLERS = new Set(
  'um uh uhm hmm er ah like you know so yeah okay ok actually basically just really well no wait sorry i mean kind of sort the a an and or to of in on it is that this can please'.split(
    ' ',
  ),
);

/** Distinct spoken words that carry content (3+ letters, not fillers). */
function contentWords(raw: string): string[] {
  const ws = raw
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .filter((w) => w.length >= 3 && !FILLERS.has(w));
  return [...new Set(ws)];
}

/** At least this share of what was said must survive (self-corrections drop some, not most). */
export const MIN_KEPT = 0.35;

/**
 * True when the output plausibly says the same thing as the person:
 * - not much longer (fillers removed and names joined only ever shrink it), so nothing was added;
 * - not hollowed out: enough of their content words survive (as words, or inside joined names
 *   like cartTotal / total.ts), so nothing they meant was silently dropped.
 */
export function plausible(raw: string, polished: string): boolean {
  if (!polished) return words(raw) <= 2; // a real utterance must not vanish
  if (words(polished) > Math.ceil(words(raw) * 1.25) + 4) return false;
  const said = contentWords(raw);
  if (said.length < 3) return true;
  const out = polished.toLowerCase();
  const kept = said.filter((w) => out.includes(w)).length;
  return kept / said.length >= MIN_KEPT;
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
    // A cut-off answer would silently drop the end of what they said.
    if (turn.stopReason === 'max_tokens')
      return { polished: false, reason: 'error', ms: elapsed() };
    const text = cleanOutput(turn.text);
    if (!plausible(raw, text)) return { polished: false, reason: 'error', ms: elapsed() };
    return { polished: true, text, ms: elapsed() };
  } catch {
    return { polished: false, reason: timeout.aborted ? 'timeout' : 'error', ms: elapsed() };
  }
}
