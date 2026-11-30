import { DecisionRecord, Id, JevEngineKind, JevResult, PolicyOutcome } from '@desiide/protocol';
import * as z from 'zod';

/**
 * Messages of the Decisions view (UI-5). The host owns the records (from `decisions.list` and live
 * `decision_made` events) and sends the whole view state; the webview only renders and asks.
 */

/** Newest records the host keeps and sends. Older ones are fetched with "Show older". */
export const MAX_DECISIONS = 500;

/** A task the timeline can be filtered to. */
export const DecisionTask = z.object({
  id: Id,
  /** The instruction, trimmed for a picker. Absent for tasks from an earlier session. */
  title: z.string().max(200).optional(),
});
export type DecisionTask = z.infer<typeof DecisionTask>;

/**
 * Where decisions come from right now.
 * - `off`: Jev isn't set up; the built-in rules decide (the normal Alpha state).
 * - `configured`: Jev is set up but hasn't decided anything this session yet.
 * - `connected`: the latest decision came from Jev.
 * - `degraded`: Jev is set up, but the latest decisions fell back to the rules.
 */
export const JevStatusKind = z.enum(['off', 'configured', 'connected', 'degraded']);
export type JevStatusKind = z.infer<typeof JevStatusKind>;

/**
 * The session's savings against an "always the strong model" baseline. Absent from the state when
 * no model has a price (nothing to estimate). `complete: false` means some usage can't be priced,
 * so the money figures are shown as "—".
 */
export const Savings = z.object({
  localTasks: z.int().nonnegative(),
  cloudTasks: z.int().nonnegative(),
  complete: z.boolean(),
  /** Set only when `complete`. Negative when the routing cost more than the baseline. */
  savedUsd: z.number().optional(),
  spentUsd: z.number().nonnegative().optional(),
  baselineUsd: z.number().nonnegative().optional(),
  /** Why the figures are incomplete, for the tooltip. */
  missing: z.string().max(300).optional(),
});
export type Savings = z.infer<typeof Savings>;

/** The policy thresholds in force, shown in "Why?" for gate decisions (labeled as current). */
export const GateThresholds = z.object({
  mode: z.enum(['conservative', 'strict']),
  values: z.record(z.string(), z.number()),
});
export type GateThresholds = z.infer<typeof GateThresholds>;

export const DecisionsState = z.object({
  /** Newest first. */
  records: z.array(DecisionRecord).max(MAX_DECISIONS),
  tasks: z.array(DecisionTask),
  /** Human text for every reason label in `records` (JEV-2's `describeReason`, host side). */
  reasons: z.record(z.string(), z.string()),
  jev: JevStatusKind,
  savings: Savings.optional(),
  thresholds: GateThresholds,
  /** More, older records exist in the log. */
  more: z.boolean(),
  /** The log couldn't be read; the timeline shows only this session's decisions. */
  error: z.string().max(500).optional(),
});
export type DecisionsState = z.infer<typeof DecisionsState>;

const EngineRun = z.object({
  engine: JevEngineKind,
  result: JevResult,
  policyOutcome: PolicyOutcome.optional(),
  latencyMs: z.int().nonnegative(),
});
export type EngineRun = z.infer<typeof EngineRun>;

export const ReplayView = z.object({
  rules: EngineRun,
  jev: EngineRun.optional(),
  jevError: z.string().optional(),
  differs: z.boolean(),
});
export type ReplayView = z.infer<typeof ReplayView>;

export const DecisionsToWebview = [
  z.object({ type: z.literal('decisions.state'), state: DecisionsState }),
  /** Answer to `decisions.replay`: either `replay` or an actionable `error`. */
  z.object({
    type: z.literal('decisions.replayed'),
    id: Id,
    replay: ReplayView.optional(),
    error: z.string().max(500).optional(),
  }),
] as const;

export const DecisionsToHost = [
  z.strictObject({ type: z.literal('decisions.replay'), id: Id }),
  /** Fetch the next page of older decisions from the log. */
  z.strictObject({ type: z.literal('decisions.more') }),
  /** The Jev status pill: open Settings on the Jev section. */
  z.strictObject({ type: z.literal('decisions.openJevSettings') }),
] as const;

export type ExtensionToWebviewDecisions = z.infer<(typeof DecisionsToWebview)[number]>;
