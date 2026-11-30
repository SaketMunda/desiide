import type { DecisionRecord, PolicyOutcome } from '@desiide/protocol';

/**
 * Turns decision records into what a person reads first: one plain sentence in Desiide's voice
 * ("Your call on `npm run migrate`: it touches a sensitive file."). The numbers stay underneath as
 * the receipt. The person is the one in charge: Desiide explains its calls, it never lectures.
 */

export type DecisionKind = 'gate' | 'route' | 'escalation';

/** One check as the person sees it: a gate's questions, or a task's routing questions. */
export interface DecisionGroup {
  /** The first record's id (what `decisions.focus` and the transcript chip point at). */
  id: string;
  kind: DecisionKind;
  taskId: string | null;
  /** Oldest first, as they were asked. */
  records: DecisionRecord[];
  /** Newest record's time. */
  ts: string;
}

export type HeadlineTone = 'done' | 'needs' | 'blocked' | 'decision';

/** `lead` + `code` (monospace) + `tail`; render them in order. */
export interface Headline {
  lead: string;
  code?: string | undefined;
  tail?: string;
  tone: HeadlineTone;
}

const ESCALATION_QUESTIONS = new Set(['escalate', 'escalation_need']);

export function kindOf(r: DecisionRecord): DecisionKind {
  if (ESCALATION_QUESTIONS.has(r.question)) return 'escalation';
  return r.pack.startsWith('risk_gate@') ? 'gate' : 'route';
}

function groupKey(r: DecisionRecord): string {
  const kind = kindOf(r);
  // A gate is one action (one state); routing spans two packs (workflow_select + cost_route).
  return `${kind}|${r.taskId ?? ''}|${kind === 'gate' ? r.stateHash : ''}`;
}

/**
 * Groups records into checks. Input is newest first (as the view keeps them); groups come back
 * newest first, each group's records oldest first. A record joins the group before it when it's
 * the same check and that question wasn't asked yet, so the same command run twice stays two cards.
 */
export function groupDecisions(newestFirst: readonly DecisionRecord[]): DecisionGroup[] {
  const groups: DecisionGroup[] = [];
  let current: DecisionGroup | undefined;
  let currentKey = '';
  for (let i = newestFirst.length - 1; i >= 0; i--) {
    const r = newestFirst[i];
    if (!r) continue;
    const key = groupKey(r);
    if (current && key === currentKey && !current.records.some((x) => x.question === r.question)) {
      current.records.push(r);
      current.ts = r.ts;
      continue;
    }
    current = { id: r.id, kind: kindOf(r), taskId: r.taskId, records: [r], ts: r.ts };
    currentKey = key;
    groups.push(current);
  }
  return groups.reverse();
}

export function outcomeOf(group: DecisionGroup): PolicyOutcome | undefined {
  return group.records.find((r) => r.policyOutcome)?.policyOutcome;
}

export function workflowOf(group: DecisionGroup): string | undefined {
  for (const r of group.records) {
    if (r.workflow) return r.workflow;
    if (r.question === 'workflow' && r.result.kind === 'choice') return r.result.selected;
  }
  return undefined;
}

/** Reasons of the whole check, de-duplicated, in the order they were given. */
export function reasonsOf(group: DecisionGroup): string[] {
  return [...new Set(group.records.flatMap((r) => r.reasons))];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const int = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) ? v : undefined;

/** What the action was, in words, for a gate: a command goes in `code`. */
function subject(state: Record<string, unknown>): { words?: string; code?: string } {
  const command = str(state['command']);
  if (command) return { code: command.length > 80 ? `${command.slice(0, 79)}…` : command };
  const n = int(state['editFileCount']);
  switch (state['actionType']) {
    case 'apply_edit':
      return { words: n === undefined || n === 1 ? 'this edit' : `editing ${n} files` };
    case 'run_tests':
      return { words: 'running your tests' };
    case 'lint':
      return { words: 'running the linter' };
    case 'git_commit':
      return { words: 'this commit' };
    case 'git_push':
      return { words: 'this push' };
    case 'install_dependency':
      return { words: 'installing a package' };
    case 'delete_file':
      return { words: 'deleting a file' };
    default: {
      const files = Array.isArray(state['filesTouched']) ? state['filesTouched'].length : 0;
      return { words: files === 1 ? 'reading a file' : 'this step' };
    }
  }
}

/** The reason to say out loud, most telling first. */
const SPOKEN_ORDER = [
  'deny_list',
  'sensitive_file',
  'outside_workspace',
  'destructive_action',
  'high_risk_area',
  'irreversible',
  'privileged',
  'inline_code',
  'multi_file_edit',
  'not_safe_now',
  'jev_uncertain',
  'jev_unavailable',
  'unparsable_command',
  'command_substitution',
  'background_process',
  'gate_error',
  'read_only_allow',
  'approved_for_task',
  'jev_confident',
];

function head(label: string): string {
  const i = label.indexOf(':');
  return i < 0 ? label : label.slice(0, i);
}

export function primaryReason(labels: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestRank = Infinity;
  for (const l of labels) {
    const rank = SPOKEN_ORDER.indexOf(head(l));
    const r = rank < 0 ? SPOKEN_ORDER.length : rank;
    if (r < bestRank) {
      best = l;
      bestRank = r;
    }
  }
  return best;
}

/** JEV-2's prefixes that the headline already says in its own words. */
const SPOKEN_PREFIX = /^(Blocked|Adjusted by policy|Handed to the stronger model):\s*/;

/** "Blocked: force-pushes main" → "force-pushes main"; first letter lowered for mid-sentence use. */
function spoken(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const t = text.replace(SPOKEN_PREFIX, '').replace(/[.\s]+$/, '');
  return t ? t.charAt(0).toLowerCase() + t.slice(1) : undefined;
}

const WORKFLOW_LINES: Record<string, { lead: string; tail: string }> = {
  'local-single': { lead: 'Kept this on your machine.', tail: ' The local model has it.' },
  'cloud-single': { lead: 'Sent this to the cloud model.', tail: ' It needs more muscle.' },
  'local-cloud-cascade': {
    lead: 'Local model goes first.',
    tail: ' The cloud model only steps in if it gets stuck.',
  },
  'cloud-with-critique': {
    lead: 'Cloud model builds it,',
    tail: ' a second model double-checks.',
  },
};

export const WORKFLOW_NAMES: Record<string, string> = {
  'local-single': 'local',
  'cloud-single': 'cloud',
  'local-cloud-cascade': 'local → cloud',
  'cloud-with-critique': 'cloud + review',
};

function scoreOf(group: DecisionGroup, question: string): number | undefined {
  const r = group.records.find((x) => x.question === question);
  return r?.result.kind === 'score' ? r.result.score : undefined;
}

/**
 * The one sentence a card leads with. `reasons` maps labels to human text (the host translates
 * with JEV-2's `describeReason`); an unknown label is simply not spoken.
 */
export function headline(
  group: DecisionGroup,
  reasons: Readonly<Record<string, string>>,
): Headline {
  const labels = reasonsOf(group);
  const say = (label: string | undefined) => (label ? spoken(reasons[label]) : undefined);

  if (group.kind === 'gate') {
    const first = group.records[0];
    const { words, code } = subject(first?.state ?? {});
    const why = say(primaryReason(labels));
    const outcome = outcomeOf(group);
    const tail = (t: string | undefined) => (t ? `: ${t}.` : '.');
    if (outcome === 'block') {
      return {
        lead: words ? `Stopped ${words}` : 'Stopped',
        code,
        tail: tail(why),
        tone: 'blocked',
      };
    }
    if (outcome === 'auto') {
      return {
        lead: words ? `Went ahead with ${words}` : 'Went ahead with',
        code,
        tail: tail(why),
        tone: 'done',
      };
    }
    return {
      lead: words ? `Your call on ${words}` : 'Your call on',
      code,
      tail: tail(why),
      tone: 'needs',
    };
  }

  if (group.kind === 'escalation') {
    const escalated = group.records.find((r) => r.question === 'escalate');
    if (escalated) {
      const detail = escalated.reasons.find((l) => l.startsWith('escalated:'));
      const why = say(detail);
      return {
        lead: 'Handed this to the stronger model',
        tail: why ? `: ${why}.` : '.',
        tone: 'decision',
      };
    }
    const need = scoreOf(group, 'escalation_need');
    return {
      lead: 'Local model is on it.',
      tail: need === undefined ? '' : ` Odds it needs help: ${need}/4.`,
      tone: 'decision',
    };
  }

  // Routing.
  const workflow = workflowOf(group);
  if (labels.includes('user_override') || labels.includes('policy_override:user_choice')) {
    return {
      lead: 'Going with your pick:',
      code: workflow ? (WORKFLOW_NAMES[workflow] ?? workflow) : undefined,
      tail: '.',
      tone: 'decision',
    };
  }
  if (workflow) {
    const line = WORKFLOW_LINES[workflow] ?? { lead: `Routed to ${workflow}.`, tail: '' };
    const override = say(labels.find((l) => l.startsWith('policy_override:')));
    return {
      lead: line.lead,
      tail: override ? ` Why: ${override}.` : line.tail,
      tone: 'decision',
    };
  }
  const cheap = scoreOf(group, 'cheap_success');
  if (cheap !== undefined) {
    return cheap >= 3
      ? { lead: 'Looks like a job for the local model.', tail: ` (${cheap}/4)`, tone: 'decision' }
      : {
          lead: 'This one probably needs a strong model.',
          tail: ` (${cheap}/4)`,
          tone: 'decision',
        };
  }
  return { lead: 'Picked a route for this task.', tone: 'decision' };
}

/** The receipt line's pack names: `risk_gate@1` stays visible, this is just the friendly half. */
export const PACK_LABELS: Record<string, string> = {
  risk_gate: 'safety check',
  workflow_select: 'routing',
  cost_route: 'cost',
};

/** Questions in words, for the per-question rows. */
export const QUESTION_TEXT: Record<string, string> = {
  safe_now: 'Safe to run now?',
  reversible: 'Can it be undone?',
  high_risk_area: 'Risky area?',
  workflow: 'Which workflow?',
  complexity: 'How complex?',
  escalation_need: 'Will it need help?',
  cheap_success: 'Can the cheap model do it?',
  escalate: 'Hand it over?',
};

export function questionText(question: string): string {
  return QUESTION_TEXT[question] ?? question.replace(/_/g, ' ');
}

/** The groups the timeline shows: one task's, or every task's. */
export function filterGroups(
  groups: readonly DecisionGroup[],
  taskId: string | 'all',
): DecisionGroup[] {
  return taskId === 'all' ? [...groups] : groups.filter((g) => g.taskId === taskId);
}

/** The group a record id belongs to (an approval card links to any of a gate's records). */
export function groupContaining(
  groups: readonly DecisionGroup[],
  recordId: string,
): DecisionGroup | undefined {
  return groups.find((g) => g.records.some((r) => r.id === recordId));
}
