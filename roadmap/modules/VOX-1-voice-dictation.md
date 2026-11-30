# VOX-1 · Voice dictation (Wispr-Flow-class)

**Status:** todo · **Milestone:** Alpha (**blocks the public demo**) · **Size:** L · **Depends on:** UI-2, UI-6, MOD-1, EDT-2 · **Skills:** ide-editor-shell, ide-model-adapters, ide-orchestration-core

## Purpose
Speaking is the main way into Desiide (ADR-024). Hold a key, say what you want in your own messy words, and clean, correct text lands in the Prompt Box, ready to send or already sent. It has to feel as good as Wispr Flow: fast, accurate on code words, and forgiving of how people actually talk. A non-technical person should never need to type to get started.

## Scope
**1. Capture (start with a spike, ≤ half a session)**
- Confirm whether a `desiide-ai` webview can call `getUserMedia` in the app. If not, add one workbench patch (`NN-webview-microphone.patch`) that grants microphone permission to `desiide-ai` webviews only. Record the finding and the patch reason in the patch header (ADR-002).
- Capture 16 kHz mono and stream chunks to the host, then to the orchestrator over the existing JSON-RPC stdio (no ports, ADR-003).
- Stock VS Code without the patch: the mic button explains that voice needs the Desiide app (Beta decides on a native helper).

**2. Speech-to-text adapters (`packages/models`, `ModelAdapter` family)**
- **OpenAI-compatible transcription** (`/v1/audio/transcriptions`, streaming where the server supports it). One adapter covers OpenAI, Groq, and **local** Whisper/Parakeet servers that speak the same API (loopback → `local`, ADR-017).
- **One native streaming adapter** for the best-latency cloud option (Deepgram is the reference). Verify the current API and pricing when building, and record it in the handoff.
- Pass the workspace vocabulary as the provider's prompt or keyterm hint where it's supported.
- Protocol (additive): speech model kinds, the roles `transcribe` / `polish` / `speak`, and `voice.*` RPC methods and events (start, chunk, partial transcript, final, error).

**3. The polish pass (what makes it Wispr-class)**
- Transcript → the `polish` role (defaults to `cheap`). The prompt carries only the workspace vocabulary: open file names, symbols from the active editor, recent `@mentions`, and the user's personal vocabulary. It never carries file contents.
- Rules:
  - remove fillers;
  - fix punctuation and casing;
  - keep code identifiers and paths exact (`cartTotal`, `src/cart/total.ts`);
  - apply spoken self-corrections ("…the cart file, no, the checkout file");
  - turn "at file total dot ts" into an @mention chip when the file exists;
  - **never add intent the person didn't say**.
- Skippable in settings (raw transcript). If polish fails or times out (budget ~800 ms), fall back to the raw transcript and say so quietly.

**4. Interaction**
- **Hold-to-talk** hotkey (default `Alt+Space`, rebindable) anywhere in the app, plus a mic button in the Prompt Box. Tap-to-toggle for long thoughts.
- **Live feedback:**
  - a calm waveform and partial transcript in the Prompt Box;
  - the mic indicator stays visible while listening (amber ring, ADR-023);
  - release → the polished text replaces the partial with one soft settle animation (≤ 240 ms, none under reduced motion).
- "Send on release" is a setting: off by default for Alpha, on for people who trust it.
- Dictating into the focused text editor is a stretch goal inside this module. Ship it only if Prompt Box dictation meets every AC first.
- Errors are kind and actionable: no mic permission, no `transcribe` model configured ("Set up voice" opens Settings → Voice), provider auth or rate limit.

**5. Settings & onboarding (extends UI-6)**
- A **Voice** section: the transcribe, polish and speak models with Test buttons (record 3 s → shows the transcript), language, hotkey, push-to-talk vs toggle, personal vocabulary, send on release.
- Onboarding gets a "Talk to Desiide" step: pick a recommended cloud STT (paste a key) or local, then a 5-second "say hello" test.

## Privacy (ADR-024, non-negotiable)
- Audio only reaches the configured STT endpoint. It's never sent to Jev, never written to disk or logs, and buffers are freed after transcription.
- Transcripts are prompts: not logged at `info`.
- No listening without the hotkey or toggle. No wake word.

## Acceptance criteria
1. **Accuracy on a fixed script:** a recorded 20-utterance fixture (casual speech, fillers, self-corrections, code identifiers and paths from the sample repo) through the reference cloud STT + polish gives a word error rate ≤ 5% on the final text. Identifiers and paths are 100% exact. The fixture and scorer live in the repo, and live runs only happen under `DESIIDE_LIVE=1`.
2. **Speed:** on the reference cloud setup, key release → polished text in the Prompt Box at p50 ≤ 1.0 s and p95 ≤ 1.8 s for a 10-second utterance (measured and recorded).
3. **Local works too:** the same fixture runs fully offline through a local OpenAI-compatible Whisper server + a local polish model. WER is reported, with no hard bar. No network request leaves the machine (asserted).
4. **Privacy:** with a sentinel phrase in the audio, the sentinel never appears in logs, the decision log, Jev payloads, or files on disk. No audio file is ever written.
5. **Hands-only check:** a person completes the Alpha demo task (describe a bug fix → approve the diff) without touching the keyboard except the hold-to-talk key (recorded manual QA).
6. Reduced motion: no animation. Keyboard and screen-reader users can start and stop dictation and hear the result announced.

## Mock strategy
STT and polish adapters are tested with recorded HTTP/WebSocket fixtures (no live calls in CI). The UI is built against a fake `voice.*` stream that replays the fixture transcript with realistic partials and timing.

## Handoff notes
_(filled by the build session)_
