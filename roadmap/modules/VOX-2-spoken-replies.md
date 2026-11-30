# VOX-2 · Spoken replies (voice out)

**Status:** todo · **Milestone:** Alpha · **Size:** M · **Depends on:** VOX-1, UI-3, UI-4 · **Skills:** ide-editor-shell, ide-model-adapters

## Purpose
Close the loop for voice-first (ADR-024): Desiide can *tell* you what it did and what it needs, so a person can work hands-free and eyes-free for a while. It's opt-in and short, and it never reads code aloud.

## Scope
- **TTS adapters:** OpenAI-compatible speech (`/v1/audio/speech`), which covers **local Kokoro** servers and cloud OpenAI-style TTS, plus one cheap/low-latency native cloud option (verify current options when building). Addressed by the `speak` role. Streaming playback, with first audio in ≤ 400 ms on the reference cloud setup.
- **What gets spoken:**
  - a one or two sentence summary when a task finishes ("Fixed the rounding in the cart total. Two files changed, tests pass. Want to review?");
  - "needs you" moments in UI-5's plain-language voice ("Your call on npm run migrate: it touches billing files.");
  - errors in plain words.

  Never code, diffs, paths longer than a file name, or secrets. The summary comes from the task's own final message, condensed by the `polish` role.
- **Barge-in:** pressing hold-to-talk, or speaking while VOX-1 listens, stops playback immediately.
- **Answer by voice:** after a "needs you" prompt, "yes / go ahead / approve" or "no / stop" maps to the approval actions. It **always shows the card and the transcript of what you said**. Deny-listed actions can never be approved by voice (they can't be approved at all). Multi-file edits still need a look at the diff unless the user turns on "approve edits by voice" in settings. This doesn't loosen gating; it's another way to click the same button.
- Settings (Voice section): speak on/off (**off by default**), voice, speed, which moments speak.

## Acceptance criteria
1. Off by default. Turned on, a finished task speaks its summary, and a pending approval speaks its headline (recorded fixtures).
2. Barge-in stops audio in ≤ 150 ms (measured).
3. Nothing code-like is spoken: a test feeds transcripts full of code and paths and asserts the spoken text has none beyond file names.
4. Voice approval: "approve" on a single-command confirm works and is shown in the card. A deny-listed action ignores it. A multi-file edit requires the diff view unless the setting is on.
5. Kokoro via a local OpenAI-compatible server works fully offline (asserted no external request).

## Handoff notes
_(filled by the build session)_
