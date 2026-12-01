# VOX-1 dictation eval

Measures what ADR-024 promised: Wispr-Flow-class dictation. `script.json` has 20 things people
actually say to a coding agent, with fillers, self-corrections, code names and paths, plus the text
that should land in the Prompt Box.

1. **Record** (once, ~5 min): `scripts/voice-eval-record.sh` writes `audio/01.wav … 20.wav`. Read each
   line the way you'd talk, not like a newsreader. `--synth` makes a `say` version for smoke tests
   only (synthetic speech is too clean to count for AC1).
2. **Run** against a provider (live calls, your keys from the environment, never from files):

   ```sh
   DESIIDE_LIVE=1 DESIIDE_LIVE_STT=deepgram DESIIDE_LIVE_DEEPGRAM_KEY=… \
   DESIIDE_LIVE_POLISH_URL=https://api.groq.com/openai/v1 DESIIDE_LIVE_POLISH_KEY=… \
   DESIIDE_LIVE_POLISH_MODEL=qwen/qwen3.8-27b \
   pnpm -F @desiide/orchestrator exec vitest run src/voice/eval
   ```

   Local (AC3): `DESIIDE_LIVE_STT=local DESIIDE_LIVE_STT_URL=http://localhost:8000/v1
DESIIDE_LIVE_STT_MODEL=<model>` plus an Ollama polish model
   (`DESIIDE_LIVE_POLISH_PROVIDER=ollama DESIIDE_LIVE_POLISH_URL=http://localhost:11434/v1`).

3. **Read** `audio/report-<stt>.json`: WER, identifiers, p50/p95 latency, and every row (raw → text).

Pass bars: cloud WER ≤ 5 %, identifiers 100 %, p50 ≤ 1.0 s, p95 ≤ 1.8 s from letting go. Local:
reported, plus no request leaves the machine.
