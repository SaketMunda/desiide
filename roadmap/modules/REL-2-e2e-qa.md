# REL-2 · E2E & QA

**Status:** todo · **Milestone:** Alpha (app), Beta (standalone extension) · **Size:** M · **Depends on:** UI-4, COR-2 · **Skills:** ide-editor-shell, ide-orchestration-core

## Purpose
Prove the whole product works the way a user uses it, before every release.

## Scope
- `@vscode/test-electron` suite run against the **built Desiide app** (`vscodeExecutablePath`), with the extension loaded and the orchestrator using a **scripted fake model** (enabled via a test-only setting, which isn't reachable in production builds).
- Scenarios (Alpha):
  1. Bug-fix task → edit proposed → accept → file changed → tests pass → `done`.
  2. Gated command → confirm → runs.
  3. Deny-listed command → blocked, no approve control.
  4. Cascade escalation visible in the Decision panel.
  5. Cancel mid-task.
  6. Orchestrator crash → auto-restart → next task works.
  7. Voice (ADR-024): a recorded audio fixture through a fake `transcribe` model → polished text in the Prompt Box → task runs. The mic indicator shows while capturing, and no audio is written to disk.
- `docs/manual-qa.md`: the timed onboarding check (UI-6), theme checks, keyboard-only pass, and a live-model smoke with Ollama + Claude.
- Perf checks: activation time and orchestrator cold start against the STANDARDS budgets, reported in CI.
- (Beta) Run the same suite in stock VS Code with the standalone extension installed.

## Acceptance criteria
1. All Alpha scenarios are green in CI on macOS + Linux, against the built app.
2. The manual QA doc has been executed once, with results recorded in the PR.
3. Perf numbers are within budget or have a filed follow-up.

## Handoff notes
_(filled by the build session)_
