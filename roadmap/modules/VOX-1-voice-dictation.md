# VOX-1 · Voice dictation (Wispr-Flow-class)

**Status:** review · **Milestone:** Alpha (**blocks the public demo**) · **Size:** L · **Depends on:** UI-2, UI-6, MOD-1, EDT-2 · **Skills:** ide-editor-shell, ide-model-adapters, ide-orchestration-core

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

**Built (branch `mod/VOX-1-voice-dictation`; editor fork branch `vox-1-microphone`).** Hold ⌥Space (Ctrl+Alt+Space off macOS) or the mic button and talk. What you said streams to the configured speech-to-text model, gets tidied by a fast chat model that knows the workspace's names, and lands at the caret in the Prompt Box. Files you name become chips.

**1. Capture: spike result and patch.** Stock VS Code blocks the mic in webviews at three layers:
- the outer iframe's Permissions Policy;
- the inner `pre/index.html` frame's own `allow` list;
- electron-main's permission handlers, which grant `media` to the workbench only.

`editor/patches/desiide/04-webview-microphone.patch` adds `microphone` to both frames **only for `desiide.desiide-ai`**, and grants `media` to webviews for **audio only**. Other extensions' webviews never get the Permissions Policy, so Chromium refuses them before any handler is asked. The `pre/index.html` CSP script hash is updated. The macOS build already declares `NSMicrophoneUsageDescription` and the `audio-input` entitlement.

**2. Protocol (additive).**
- Config: `speechModels[]` (`SpeechModelConfig`, kind `transcribe | speak`, provider `openai-compatible | deepgram`, keys `secret:` only), `RolesConfig.transcribe / polish / speak`, and `voice` (`VoiceConfig`).
- RPC: `voice.start / audio / stop / cancel`, plus the `voice.partial` notification.
- Types: `AudioFormat` (16 kHz mono s16le), `VoiceVocabulary` (names only), `VoiceResult`, `MAX_VOICE_SECONDS` = 300.
- Documented in `docs/protocol.md`, with fixtures.

**3. Speech-to-text adapters (`packages/models/src/speech/`).**
- `createOpenAITranscriber`: batch WAV upload to `/audio/transcriptions`, with the vocabulary as `prompt`. Covers OpenAI, Groq, and local Whisper servers.
- `createDeepgramTranscriber`: live WebSocket with interim results, Nova-3 `keyterm`s, `CloseStream` on release. The key goes in `Sec-WebSocket-Protocol`.
- `createSpeechRegistry`: by role; a single model is the fallback.
- `httpRequest` gained an additive `form` body.

**4. Polish (`packages/orchestrator/src/voice/polish.ts`).**
- One tool-less chat turn: reasoning off, temperature 0, a timeout (default 1.5 s), names-only vocabulary, three worked examples.
- Guards reject output that **adds** (more than 1.25× the words + 4) or **hollows out** (keeps < 35% of the spoken content words). On rejection or timeout, the raw transcript is used and the UI says so quietly.
- `registerVoiceHandlers`: one session at a time, ordered `seq`, duplicates ignored, gaps fail. Audio is in memory only and dropped at the end. Logs carry sizes and timings only.

**5. Extension.**
- `VoiceService` (host, no `vscode`): queues audio behind `voice.start`, because vocabulary gathering is async.
- `VoiceController`: vocabulary = open editors + the active file's symbols (300 ms budget); `desiide.voice.dictate` command.
- Webview:
  - `MicCapture` (ScriptProcessor → downsample → 16-bit → 100 ms base64 chunks);
  - a pure state machine (`voiceReducer`); `HotkeyTracker` (OS key repeats = held; repeats stopping = release, because the panel can't see the key-up when the editor has focus);
  - `VoiceStrip`: amber listening strip, live waveform, partial words, "Tidying up what you said…", kind errors with Set up / Try again;
  - mic button; insert at caret; spoken `@path` → chips (only files that exist); lime settle; "Added: …" live region; send on release.
- **Settings → Voice:**
  - presets: Deepgram (recommended), Groq Whisper, OpenAI, On this computer;
  - key goes to the keychain;
  - a "your voice goes to …" line;
  - a 4 s **Say something** test showing *You said* vs *Desiide wrote* with timings;
  - behaviour settings: hold/tap, send right away, tidy up + model, language, words to always get right.
- Onboarding step 4, "Talk to Desiide".
- Every roles write now keeps the voice roles.

**Evidence** (`scripts/verify.sh` green: 2,294+ tests; `test:webview` green)
- **AC1, AC2 (cloud accuracy + speed):** the harness is built; **the run is pending your recording and a key.**
  - `src/voice/eval/script.json` (20 utterances, 23 identifiers), `score.ts` (WER, identifier exactness, percentiles; unit-tested), `voice.live.test.ts` (real-time-paced streaming, asserts the bars), `scripts/voice-eval-record.sh`.
  - Polish-only run on this Mac (`DESIIDE_LIVE_STT=none`, local `qwen3.5:2b`): WER 26%, identifiers 15/23, p50 507 ms / p95 568 ms. **A 2B model is too weak to polish**: it dropped "but don't touch anything else" once, in a way no word-count guard can tell apart from a self-correction. The demo needs a capable fast polish model (a fast cloud model, or ≥ 7B local).
- **AC3 (local):** `DESIIDE_LIVE_STT=local` asserts every request is loopback. **Pending a local Whisper server** (none on this machine).
- **AC4 (privacy):**
  - `voice.test.ts` "what was said never reaches the info log" (sentinel phrase);
  - adapters redact a sentinel key (`speech.test.ts`);
  - the settings key never reaches posts, logs or writes (`settings/voice.test.ts`);
  - no audio file is written anywhere in the code path (audio lives in session memory only).
- **AC5 (hands-only):** manual QA pending, with send-right-away on.
- **AC6 (accessibility):** the mic button works from the keyboard (Enter/Space toggle); the strip is `role=status`; landed text is announced; reduced motion = 0 animations (`test/webview/voice.mjs`, which also runs real `getUserMedia` capture with Chromium's fake mic in three themes).

**Deviations**
- **Hold-to-talk with the editor focused** relies on OS key repeat (VS Code keybindings have no key-up). If key repeat is off, holding behaves like tap-tap. With the Desiide panel focused, the real key-up is used.
- **Hotkey:** Ctrl+Alt+Space off macOS (Alt+Space opens the window menu on Windows and Linux).
- **ScriptProcessorNode** instead of an AudioWorklet: a worklet module would need loading under the nonce CSP. Follow-up below.
- **Deepgram fixtures** are hand-written from the documented live API, not recorded (no key here). The first live run should replace or confirm them.
- **Send on release** is off by default, as the brief says; turn it on for AC5.
- **Prefilled models:** `nova-3` for Deepgram and `whisper-large-v3-turbo` for Groq are editable defaults. Verify they're current on the first live run.

**Known gaps**
- Editor dictation (the stretch goal) isn't built.
- Partial text only appears with Deepgram (batch providers show the waveform, then the text).
- The standalone VS Code extension shows "Voice needs the Desiide app".

**Follow-ups**
- **You:** record the script (`scripts/voice-eval-record.sh`), run the cloud eval with a Deepgram (or Groq) key plus a fast polish model, and do the hands-only check. Then this module's ACs can be signed off.
- AudioWorklet capture.
- Barge-in and voice approvals live in VOX-2.
- **Planning:** pick the default polish model to recommend in onboarding (e.g. a fast Groq-hosted model). The 2B local result says "local-only" users need a bigger model.

