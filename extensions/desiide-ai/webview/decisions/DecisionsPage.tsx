import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { DecisionRecord } from '@desiide/protocol';
import {
  PACK_LABELS,
  WORKFLOW_NAMES,
  filterGroups,
  groupContaining,
  groupDecisions,
  headline,
  outcomeOf,
  questionText,
  reasonsOf,
  workflowOf,
  type DecisionGroup,
  type Headline,
} from '../../shared/decisions/logic.ts';
import type {
  DecisionsState,
  GateThresholds,
  JevStatusKind,
  Savings,
} from '../../shared/decisions/model.ts';
import { formatUsd, savingsLine } from '../../shared/decisions/savings.ts';
import { post, subscribe } from '../bridge.ts';
import {
  Button,
  CodeBlock,
  Codicon,
  ProbabilityBar,
  ScoreDots,
  Segmented,
  firstLanding,
} from '../ui/index.ts';
import { OUTCOME_TEXT, answerText, replayRows, statesOf, timeAgo } from './format.ts';
import { createDecisionsStore, type DecisionsSnapshot, type ReplayEntry } from './store.ts';

let shared: ReturnType<typeof createDecisionsStore> | undefined;

/** The view's store, listening before the first render so no early message is lost. */
export function decisionsStore() {
  if (!shared) {
    const store = createDecisionsStore();
    shared = store;
    subscribe((m) => {
      const out = store.handle(m);
      if (out?.replay) replay(out.replay);
    });
  }
  return shared;
}

function replay(id: string): void {
  decisionsStore().startReplay(id);
  post({ type: 'decisions.replay', id });
}

function useSnapshot(): DecisionsSnapshot {
  const store = decisionsStore();
  const [snap, setSnap] = useState(store.get());
  useEffect(() => store.subscribe(setSnap), [store]);
  return snap;
}

/** Card ids already shown: a card lands (rises + one pulse) only the first time, if it's new. */
const landed = new Set<string>();

export function DecisionsPage() {
  const { state, replays, focus } = useSnapshot();
  const groups = useMemo(() => (state ? groupDecisions(state.records) : []), [state]);
  const latestTask = groups.find((g) => g.taskId)?.taskId ?? undefined;
  const [scope, setScope] = useState<'task' | 'all'>('task');
  const [pickedTask, setPickedTask] = useState<string | undefined>();
  const [open, setOpen] = useState<string | undefined>();

  // A focus (transcript chip, approval card, Replay command) shows that card's task and opens it.
  useEffect(() => {
    if (!focus) return;
    const g = groupContaining(groups, focus.id);
    if (!g) return;
    if (g.taskId) {
      setScope('task');
      setPickedTask(g.taskId);
    } else setScope('all');
    setOpen(g.id);
    requestAnimationFrame(() =>
      document.getElementById(`decision-${g.id}`)?.scrollIntoView({
        block: 'nearest',
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      }),
    );
  }, [focus, groups]);

  if (!state) return <div class="dz-dec" aria-busy="true" />;

  const taskId = pickedTask ?? latestTask;
  const shown = scope === 'all' || !taskId ? groups : filterGroups(groups, taskId);

  return (
    <div class="dz-dec">
      <Header state={state} />
      {groups.length > 0 && (
        <div class="dz-dec__filters">
          <Segmented
            label="Show decisions for"
            options={[
              { value: 'task', label: 'This task' },
              { value: 'all', label: 'Everything' },
            ]}
            value={scope}
            onChange={setScope}
          />
          {scope === 'task' && state.tasks.length > 1 && (
            <select
              class="dz-dec__task"
              aria-label="Task"
              value={taskId}
              onChange={(e) => setPickedTask(e.currentTarget.value)}
            >
              {state.tasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title ?? `Task ${t.id.slice(0, 8)}`}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {state.error && (
        <p class="dz-dec__note" role="status">
          <Codicon name="info" /> {state.error}
        </p>
      )}
      {shown.length === 0 ? (
        <Empty />
      ) : (
        <ol class="dz-timeline" aria-label="Decisions, newest first">
          {shown.map((g) => (
            <DecisionCard
              key={g.id}
              group={g}
              state={state}
              open={open === g.id}
              onToggle={() => setOpen(open === g.id ? undefined : g.id)}
              replay={replays.get(g.id)}
            />
          ))}
        </ol>
      )}
      {state.more && (
        <div class="dz-dec__more">
          <Button variant="ghost" icon="history" onClick={() => post({ type: 'decisions.more' })}>
            Show older
          </Button>
        </div>
      )}
    </div>
  );
}

const JEV_LABEL: Record<JevStatusKind, { text: string; hint: string }> = {
  off: {
    text: 'built-in rules',
    hint: 'Decisions come from the built-in rules. Set up Jev in Settings.',
  },
  configured: { text: 'Jev ready', hint: 'Jev is set up. Its first decision will show here.' },
  connected: { text: 'Jev connected', hint: 'The latest decision came from Jev.' },
  degraded: {
    text: 'Jev offline · rules',
    hint: 'Jev is set up but unreachable, so the rules are deciding. Check Settings.',
  },
};

function Header({ state }: { state: DecisionsState }) {
  const jev = JEV_LABEL[state.jev];
  return (
    <header class="dz-dec__head">
      <div class="dz-dec__title-row">
        <h2 class="dz-dec__title">Why it did that</h2>
        <button
          type="button"
          class={`dz-jev dz-jev--${state.jev}`}
          title={jev.hint}
          aria-label={`Decision engine: ${jev.text}. Open Jev settings`}
          onClick={() => post({ type: 'decisions.openJevSettings' })}
        >
          <span class="dz-jev__dot" aria-hidden="true" />
          {jev.text}
        </button>
      </div>
      {state.savings && <SavingsMeter savings={state.savings} />}
    </header>
  );
}

function SavingsMeter({ savings: s }: { savings: Savings }) {
  const total = s.localTasks + s.cloudTasks;
  const tip = s.complete
    ? `Estimate: you spent ${formatUsd(s.spentUsd ?? 0)}; running every turn on your strong model would have cost about ${formatUsd(s.baselineUsd ?? 0)}.`
    : (s.missing ?? 'Some costs are unknown.');
  return (
    <div class="dz-savings" title={tip}>
      <span class={`dz-savings__money${s.complete && (s.savedUsd ?? 0) > 0 ? ' is-positive' : ''}`}>
        {savingsLine(s)}
      </span>
      <span class="dz-savings__tasks">
        {total === 0
          ? 'this session'
          : `${s.localTasks} of ${total} ${total === 1 ? 'task' : 'tasks'} stayed on your machine`}
      </span>
      <span class="dz-savings__est">estimate</span>
    </div>
  );
}

function Empty() {
  return (
    <div class="dz-dec__empty">
      <div class="dz-dec__empty-glyph" aria-hidden="true">
        <Codicon name="lightbulb-sparkle" />
      </div>
      <p class="dz-dec__empty-title">Nothing decided yet.</p>
      <p class="dz-dec__empty-body">
        Give Desiide a task. Every call it makes (which model, whether to ask you first) lands here
        in plain words, and you can question any of them.
      </p>
    </div>
  );
}

function HeadlineText({ h }: { h: Headline }) {
  return (
    <p class="dz-card__headline">
      {h.lead}
      {h.code && (
        <>
          {' '}
          <code class="dz-card__code">{h.code}</code>
        </>
      )}
      {h.tail}
    </p>
  );
}

interface CardProps {
  group: DecisionGroup;
  state: DecisionsState;
  open: boolean;
  onToggle: () => void;
  replay: ReplayEntry | undefined;
}

export function DecisionCard({ group, state, open, onToggle, replay: replayEntry }: CardProps) {
  const h = headline(group, state.reasons);
  const first = group.records[0] as DecisionRecord;
  const engine = group.records.some((r) => r.engine === 'jev') ? 'jev' : 'rules';
  const latency = group.records.reduce((sum, r) => sum + r.latencyMs, 0);
  const outcome = outcomeOf(group);
  const workflow = workflowOf(group);
  const landing = useRef(firstLanding(landed, group.id, group.ts, Date.now())).current;
  const [why, setWhy] = useState(false);
  const detailsId = `decision-${group.id}-details`;

  return (
    <li
      id={`decision-${group.id}`}
      class={`dz-card dz-card--${h.tone}${landing ? ' is-landing' : ''}${open ? ' is-open' : ''}`}
      data-kind={group.kind}
    >
      <span class="dz-card__dot" aria-hidden="true" />
      <HeadlineText h={h} />
      <div class="dz-card__meta">
        <span class={`dz-engine dz-engine--${engine}`}>{engine === 'jev' ? 'Jev' : 'Rules'}</span>
        {outcome && (
          <span class={`dz-outcome dz-outcome--${outcome}`}>{OUTCOME_TEXT[outcome]}</span>
        )}
        {workflow && (
          <span class="dz-outcome dz-outcome--route">{WORKFLOW_NAMES[workflow] ?? workflow}</span>
        )}
        <time dateTime={group.ts} title={new Date(group.ts).toLocaleString()}>
          {timeAgo(group.ts, Date.now())}
        </time>
        <button
          type="button"
          class="dz-card__toggle"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={onToggle}
        >
          {open ? 'Hide the math' : 'Show the math'}
          <Codicon name={open ? 'chevron-up' : 'chevron-down'} />
        </button>
      </div>

      <div id={detailsId} class="dz-card__details" hidden={!open}>
        {open && (
          <>
            <div class="dz-receipt">
              {group.records.map((r) => (
                <QuestionRow key={r.id} record={r} />
              ))}
            </div>
            <Reasons labels={reasonsOf(group)} text={state.reasons} />
            <p class="dz-receipt__line">
              <span>{first.pack}</span>
              <span>{PACK_LABELS[first.pack.split('@')[0] ?? ''] ?? ''}</span>
              <span>{latency} ms</span>
            </p>
            <div class="dz-card__actions">
              <Button
                variant="ghost"
                icon="question"
                aria-expanded={why}
                onClick={() => setWhy(!why)}
              >
                {why ? 'Hide why' : 'Why?'}
              </Button>
              <Button
                variant="ghost"
                icon="debug-rerun"
                disabled={replayEntry?.status === 'running'}
                onClick={() => replay(group.id)}
              >
                {replayEntry?.status === 'running' ? 'Replaying…' : 'Replay'}
              </Button>
            </div>
            {why && <Why group={group} thresholds={state.thresholds} />}
            {replayEntry && replayEntry.status !== 'running' && (
              <Replay record={first} entry={replayEntry} />
            )}
          </>
        )}
      </div>
    </li>
  );
}

function QuestionRow({ record: r }: { record: DecisionRecord }) {
  const q = questionText(r.question);
  const res = r.result;
  return (
    <div class="dz-q">
      {res.kind === 'noul' && (
        // Violet like every decision: a bar's color never says "good" or "bad" (a high "risky area"
        // is not a success), the outcome and the sentence do.
        <ProbabilityBar label={`${q} ${res.answer}`} value={res.pYes} tone="jev" />
      )}
      {res.kind === 'score' && (
        <div class="dz-q__row">
          <span class="dz-q__label">{q}</span>
          <ScoreDots label={q} score={res.score} />
          <span class="dz-q__value">{res.score}/4</span>
        </div>
      )}
      {res.kind === 'choice' && (
        <div class="dz-q__choice">
          <div class="dz-q__row">
            <span class="dz-q__label">{q}</span>
            <span class="dz-q__value">{res.selected}</span>
          </div>
          {Object.entries(res.probs)
            .sort(([, a], [, b]) => b - a)
            .map(([option, p]) => (
              <ProbabilityBar
                key={option}
                label={option}
                value={p}
                tone={option === res.selected ? 'jev' : 'neutral'}
              />
            ))}
        </div>
      )}
    </div>
  );
}

function Reasons({ labels, text }: { labels: string[]; text: Readonly<Record<string, string>> }) {
  if (labels.length === 0) return null;
  return (
    <ul class="dz-reasons" aria-label="Reasons">
      {labels.map((l) => (
        <li key={l} class="dz-reason" title={l}>
          {text[l] ?? l.replace(/[_:]/g, ' ')}
        </li>
      ))}
    </ul>
  );
}

const THRESHOLD_TEXT: Record<string, string> = {
  autoSafeNowMin: 'Goes ahead only if "safe now" ≥',
  autoReversibleMin: '…and "can be undone" ≥',
  autoHighRiskMax: '…and "risky area" <',
  blockSafeNowBelow: 'Stops if "safe now" <',
  maxAutoEditFiles: 'Asks for edits touching more files than',
};

export function Why({ group, thresholds }: { group: DecisionGroup; thresholds: GateThresholds }) {
  return (
    <div class="dz-why">
      <p class="dz-why__lead">
        Exactly what the engine saw. Metadata only: never your file contents.
      </p>
      {statesOf(group).map((s) => (
        <div key={s.pack} class="dz-why__state">
          <span class="dz-why__pack">{s.pack}</span>
          <CodeBlock code={s.json} language="json" />
        </div>
      ))}
      {group.kind === 'gate' && (
        <div class="dz-why__thresholds">
          <p class="dz-why__pack">Thresholds now · {thresholds.mode}</p>
          <dl>
            {Object.entries(thresholds.values).map(([k, v]) => (
              <div key={k}>
                <dt>{THRESHOLD_TEXT[k] ?? k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}

export function Replay({
  record,
  entry,
}: {
  record: DecisionRecord;
  entry: Exclude<ReplayEntry, { status: 'running' }>;
}) {
  if (entry.status === 'error') {
    return (
      <p class="dz-replay dz-replay--error" role="status">
        <Codicon name="warning" /> {entry.error}
      </p>
    );
  }
  const { replay } = entry;
  const rows = replayRows(record, replay);
  return (
    <div class={`dz-replay${replay.differs ? ' dz-replay--differs' : ''}`} role="status">
      <p class="dz-replay__verdict">
        <Codicon name={replay.differs ? 'diff' : 'pass'} />
        {replay.differs ? 'The engines disagree on this one.' : 'Same call on replay.'}
      </p>
      <table class="dz-replay__table">
        <thead>
          <tr>
            <th scope="col" />
            <th scope="col">Stored</th>
            <th scope="col">Rules</th>
            <th scope="col">Jev</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} class={r.differs ? 'is-diff' : ''}>
              <th scope="row">{r.label}</th>
              <td>{r.stored}</td>
              <td>{r.rules}</td>
              <td>{r.jev ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p class="dz-replay__foot">
        Rules {answerText(replay.rules.result)} in {replay.rules.latencyMs} ms
        {replay.jev ? ` · Jev ${answerText(replay.jev.result)} in ${replay.jev.latencyMs} ms` : ''}
        {!replay.jev &&
          (replay.jevError ? ` · Jev failed: ${replay.jevError}` : ' · Jev isn’t connected')}
      </p>
    </div>
  );
}
