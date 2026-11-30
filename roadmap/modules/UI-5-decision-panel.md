# UI-5 · Decision panel

**Status:** review · **Milestone:** Alpha · **Size:** M · **Depends on:** UI-1, JEV-4 · **Skills:** ide-editor-shell, ide-jev-decisions

## Purpose
The visible Jev brain and the product's differentiator. It shows *why* Desiide chose a model and *why* an action was gated, in structured form, with the savings made visible.

## Scope
- **Decision timeline** (per task, with a filter for all tasks): cards showing `pack@version`, question, result (selected option / score dots / yes-no-unknown), `ProbabilityBar` per option, **engine badge** (Jev / Rules), latency, policy outcome, and reason labels.
- **"Why?" expander**: the exact state sent (pretty JSON, post-redaction) and the thresholds that applied.
- **Replay** button → `decisions.replay` → side-by-side rules vs Jev result.
- **Savings meter** (header): per session, tasks routed local vs cloud and **estimated cost saved** against an "always strong model" baseline (from COR-5 usage + `costPerMTok`), clearly labeled "estimate". Hidden when no costs are known.
- Jev status: connected / rules-only / degraded (circuit open), with a link to settings.
- Microinteractions: a new card fades in and pulses in the Jev accent once. Outcome color transitions. All under 250 ms and disabled with reduced motion.
- An inline decision chip component exported for UI-3's transcript.

## Acceptance criteria
1. Renders the three golden decision fixtures (from JEV-2) correctly in all themes.
2. The "Why?" view never shows data that wasn't in the stored record.
3. The savings math is unit-tested and shows "—" when the cost data is incomplete.
4. Replay shows the diff when the engines disagree.

## Handoff notes

**Built (branch `mod/UI-5-decision-panel`).** Built with the user's direction for this module: the human stays in charge and the AI explains its calls; less clutter; plain words first, numbers underneath.

- **The Decisions view** ("Why it did that") is a calm timeline, not a dashboard. Each check is **one sentence in Desiide's voice**, with a dot colored by state (ADR-023):
  - "Your call on `npm run migrate`: touches a sensitive file."
  - "Stopped `git push --force origin main`: force-pushes or deletes main/master."
  - "Went ahead with `git status`: read-only, so it runs without asking."
  - "Local model goes first. The cloud model only steps in if it gets stuck."
  - Under each: engine badge (Jev / Rules), outcome ("asked you", "went ahead", "stopped"), route, and time ago.
- **"Show the math"** opens the receipt:
  - one row per question: `ProbabilityBar` for yes/no/unknown, `ScoreDots` for scores, and a bar per option for choices;
  - reason chips (JEV-2's `describeReason`);
  - `pack@version`, a friendly pack name, and latency;
  - **Why?** shows the exact stored state(s) as JSON, plus the policy thresholds now in force (labeled "now");
  - **Replay** shows stored vs rules vs Jev side by side, with differing rows marked.
- **Header:** the Jev status pill (built-in rules / Jev ready / Jev connected / Jev offline · rules), which opens Settings → Jev. Next to it, the **savings meter**: "~$0.42 saved · 7 of 9 tasks stayed on your machine · ESTIMATE".
- **Filter:** "This task" (newest task, with a task picker when there are several) / "Everything". "Show older" pages through the log.
- **Microinteractions:** a new card rises and its dot pulses once in violet (≤ 240 ms, only for decisions < 3 s old, seen for the first time). Outcome colors ease. All of it is off under reduced motion.
- **Links into the view:**
  - The transcript's `DecisionChip` is now a button (`decision.open`).
  - The approval card's link (UI-4) goes through `DecisionsController.focus`. That queues the focus until the view is ready, then opens that card in its task.
  - **`Desiide: Replay Decision`** (palette + the view's title bar): pick a recent decision, then see its replay.

**Public API / entry points**
- `shared/decisions/logic.ts`:
  - `groupDecisions`: gate = one action's questions; route = workflow_select + cost_route; escalation = `escalate` / `escalation_need`; the same command twice makes two cards.
  - `headline(group, reasons)`, `filterGroups`, `groupContaining`, `questionText`, `WORKFLOW_NAMES`.
- `shared/decisions/savings.ts`: `computeSavings(usage, models, strongId)`, `savingsLine`, `formatUsd`, `jevStatus`.
- `shared/decisions/model.ts`: messages `decisions.state`, `decisions.replayed` (to the webview); `decisions.replay`, `decisions.more`, `decisions.openJevSettings` (to the host). `decisions.focus` gained an optional `replay`.
- Host: `src/decisions/service.ts` (`DecisionsService`, no `vscode`) and `controller.ts`. `DesiideApi.decisions` exposes `service` and `focus`.
- `@desiide/models` gained the subpath export `./locality` (additive), so the extension can use `inferLocality` without bundling the provider SDKs.

**Evidence** (`scripts/verify.sh` green: 2176 tests)
1. **AC1 (goldens, all themes):**
   - `src/decisions/goldens.ts` decides JEV-2's example states with the **real** rules engine: routing for workflow_select + cost_route, the migration gate, and the read-only and deny-listed gates. It also runs the migration once more through an overconfident Jev, so the Jev badge appears.
   - The result is written to `shared/decisions/fixtures/goldens.json`. `goldens.test.ts` fails if that file is stale (`UPDATE_GOLDENS=1` rewrites it) and snapshots the headlines.
   - `webview/decisions/decisions.test.tsx` renders them.
   - `test/webview/decisions.mjs` (part of `test:webview`) renders them under the real CSP in Desiide Midnight, Desiide Daylight and High Contrast. It asserts tones, sentences, engine and savings. Screenshots: `.screenshots/decisions-{desiide-midnight,desiide-daylight,high-contrast}-{timeline,open}.png`, plus `-empty`.
2. **AC2 ("Why?" shows only stored data):**
   - `service.test.ts` "AC2": records reach the view exactly as stored (`toStrictEqual`).
   - `decisions.test.tsx` "shows exactly the stored state": every JSON block parses back to the stored `state`, and no id or hash leaks into the view.
   - The browser harness parses the JSON shown on screen and compares it to the fixture.
3. **AC3 (savings math):** `shared/decisions/savings.test.ts`:
   - hidden with no prices;
   - local turns are free, and the baseline is the same tokens at the strong role's price;
   - the orchestrator's `costUsd` wins over the config price;
   - an escalated cascade counts as a cloud task;
   - "—" when a cloud model is unpriced, a model was removed, or there is no priced strong model;
   - a negative saving is shown honestly.
4. **AC4 (replay diff):**
   - `decisions.test.tsx` "Replay (AC4)": rows are marked where engines disagree, and agreement and errors render calmly.
   - The browser harness clicks Replay, asserts `decisions.replay {id}` is posted, sends a disagreeing result, and asserts the two marked rows.
5. **Also:** the reduced-motion landing has 0 animations; no CSP violations; no request leaves the webview origin.

**Deviations**
- **Savings baseline:** same tokens at the strong model's price. The strong model might have used fewer turns, so the figure is labeled "estimate", and the tooltip shows spent vs baseline. A local model with no price counts as free.
- **Jev status** is derived from the settings plus the engine of the latest decision this session. There is no health RPC yet, and the circuit breaker isn't visible over RPC. "Degraded" = Jev is set up but the latest decision came from rules. Until JEV-3, an enabled Jev therefore shows "Jev offline · rules" once a decision lands. That's honest.
- **Thresholds in "Why?"** are the ones in force *now* (labeled so). They aren't in the stored record, and replay uses current settings too (JEV-4).
- **Bars are always violet:** the outcome and the sentence carry good/bad, not the bar color. A high "risky area" isn't a success.
- **Loading the log never starts the orchestrator:** it loads when the view opens while the orchestrator is running, or when it becomes ready. Activation budget is unchanged.
- The view's old dev-only "Show UI kit" empty-state button is gone. The `desiide.dev.showcase` command still works.

**Known gaps**
- The view keeps at most 500 decisions. Past that it stops offering "Show older" (rare in one session).
- Usage (savings) is per session, in memory. Tasks from earlier sessions have no titles in the picker ("Task 1a2b3c4d").
- Headlines are English-only.

**Follow-ups**
- **JEV-3:** expose the selector's `EngineStatus` (circuit open) over RPC, so "degraded" means the circuit, not just "the last answer came from rules".
- **COR-5:** routing records persist only once `onDecision` is wired to `decideWorkflow` (JEV-4 follow-up). Until then, routing cards appear only live.
- **Planning: voice-first, non-technical builders (user direction, 2026-11-30).** The user wants Desiide built on human psychology: the person feels important rather than replaced by AI, voice first, minimal management, so anyone (non-developers too) can build. UI-5's plain-language headlines are a first step: every machine decision reads as a sentence addressed to the person. Voice input/output, a "builder mode" that hides the IDE chrome, and the audience shift from "developers" (ADR-023, EXPERIENCE.md) to "anyone" are product decisions for the planning session, and probably a new ADR. The privacy angle matters: local speech-to-text, no new endpoints (CLAUDE.md).

