import { ResumeSetupDialog, SetupBar, SetupList } from './AgentSetup';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { CircleCheckBig, Ellipsis, GripVertical, Pause, Play, Plus, Square, Trash2, User, Wrench } from 'lucide-react';
import { DeleteAgentDialog } from './DeleteAgentDialog';
import { GoalRow, GoalSettings, GoalSkeleton, type AgentGoal, type Period } from './Goals';
import { ModelPanel, ModelRow, useModelChecks, useModelSlide, type Checks } from './ModelPicker';
import { getAgentModels, getAvailableModels, getLiveAgents, getSetups, runNow, setAgentModels, setAgentRunner, type AgencyState, type AgentSetup, type AvailableModels, type LiveAgent, type ModelChoice } from './builder';
import { useDismiss } from './useDismiss';
import { FlashCount } from './FlashCount';
import { ACCOUNT, AGENTS, rangeDays, rangeLabel, scaleTo, type Decisions, type Agent, type Slice, type TimeRange } from './data';
import { DEPARTMENT_ICON, type View } from './Sidebar';
import { currentOrg, isAdmin, myAccountId, scoped } from './account';
import { Skel } from './Skeleton';
import { ConnectModel, onModelsChanged } from './NoModels';
import { useOffline } from './offline';
import { Spinner } from './Busy';
import { every } from './poll';

// Slice colours come from --slice-0..4 on the card (styles.css): blue-to-gray
// normally, red at Apocalyptic, grays when the agent is stopped.
const SLICES = 5;
const sliceVar = (i: number) => `var(--slice-${i % SLICES})`;

type RunState = 'active' | 'draining' | 'stopped';

// The runner's last answer per time frame, kept across visits to the dashboard.
const lastLive: Partial<Record<TimeRange, Record<string, LiveAgent>>> = {};
// And each agent's models, and the models there are, for the same reason.
const lastModels: { choices?: Record<string, ModelChoice[]>; available?: AvailableModels[] } = {};
// And agents' setup (connectors, stars, progress bar), so they don't pop in late.
let lastSetups: Record<string, AgentSetup> = {};

const SIZE = 220;
const R = 82;
const C = 2 * Math.PI * R;
// Gap between slices, in viewBox units. Cut with a mask of straight lines so the
// gap is the same width from the inner edge to the outer edge (a dash gap along
// the arc is an angle, so it would be wider at the outside), and it's truly
// see-through so the card background and glow show through it.
const GAP = 3;
const CUT_FROM = R - 34; // past the ring's inner edge (ring is 44 wide, 50 when hovered)
const CUT_TO = R + 34; // past its outer edge
// Widest the centre total may be: the hole is 120 across (R minus half the
// 44-wide ring, doubled), less some breathing room.
const TOTAL_MAX_WIDTH = 100;

// No legend: hovering a slice highlights it and shows its label, value and share.
// `pin` shows one slice as hovered until the pointer moves over the chart (the
// help window uses it to show what hovering does).
export function Donut({
  caption,
  period,
  slices,
  format,
  loading = false,
  pin,
}: {
  caption: string;
  period?: string; // the time frame it covers ("all time"), under the caption
  slices: Slice[];
  format: (n: number) => string;
  loading?: boolean;
  pin?: number;
}) {
  const [mouse, setHover] = useState<{ i: number; x: number | string; y: number | string } | null>(null);
  const maskId = `cuts${useId().replace(/:/g, '')}`;
  // The centre total keeps its full size unless it would spill out of the hole;
  // then it shrinks just enough to fit.
  const totalRef = useRef<SVGTextElement>(null);
  const total = slices.reduce((n, s) => n + s.value, 0);
  const shown = slices.filter(x => x.value > 0).length;
  // Slice boundaries as fractions of the circle, for the gap cuts.
  const bounds: number[] = [];
  if (total > 0 && shown > 1) {
    let acc = 0;
    for (const sl of slices) {
      if (sl.value <= 0) continue;
      bounds.push(acc / total);
      acc += sl.value;
    }
  }
  const label = format(total);
  useLayoutEffect(() => {
    const fit = () => {
      const el = totalRef.current;
      if (!el) return;
      el.style.fontSize = '';
      const width = el.getComputedTextLength();
      if (width > TOTAL_MAX_WIDTH) {
        const base = parseFloat(getComputedStyle(el).fontSize);
        el.style.fontSize = `${(base * TOTAL_MAX_WIDTH) / width}px`;
      }
    };
    fit();
    // Re-measure once the web font is in, in case the first pass used a fallback.
    document.fonts.ready.then(fit);
  }, [label]);
  let offset = 0;
  // A pinned slice's tip sits near the start of its arc (top of the chart for
  // the first slice), as % of the chart.
  let pinned: typeof mouse = null;
  if (pin !== undefined && total > 0 && slices[pin]?.value > 0) {
    const before = slices.slice(0, pin).reduce((n, s) => n + Math.max(s.value, 0), 0);
    const a = ((before + slices[pin].value * 0.1) / total) * 2 * Math.PI - Math.PI / 2;
    const at = (v: number) => `${((SIZE / 2 + R * v) / SIZE) * 100}%`;
    pinned = { i: pin, x: at(Math.cos(a)), y: at(Math.sin(a)) };
  }
  const hover = mouse ?? pinned;

  return (
    <div className="chart" onMouseLeave={() => setHover(null)}>
      {/* Effect layers behind the pie: always mounted so they can fade in/out. */}
      <span className="chart-glow" aria-hidden />
      <span className="chart-sonar" aria-hidden />
      <svg
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        className="donut"
        role="img"
        aria-label={loading ? `${caption}: loading` : `${caption}: ${format(total)}`}
      >
        <defs>
          <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width={SIZE} height={SIZE}>
            <rect width={SIZE} height={SIZE} fill="white" />
            {bounds.map(f => {
              const a = f * 2 * Math.PI;
              const c = SIZE / 2;
              return (
                <line
                  key={f}
                  x1={c + CUT_FROM * Math.cos(a)}
                  y1={c + CUT_FROM * Math.sin(a)}
                  x2={c + CUT_TO * Math.cos(a)}
                  y2={c + CUT_TO * Math.sin(a)}
                  stroke="black"
                  strokeWidth={GAP}
                />
              );
            })}
          </mask>
        </defs>
        <g transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`} mask={`url(#${maskId})`}>
          {/* Track only for an empty chart - otherwise it would fill the slice gaps. */}
          {(total <= 0 || loading) && <circle cx={SIZE / 2} cy={SIZE / 2} r={R} className={`donut-track${loading ? ' skel-ring' : ''}`} />}
          {slices.map((s, i) => {
            if (s.value <= 0 || total <= 0 || loading) return null;
            const len = (s.value / total) * C;
            const seg = (
              <circle
                key={`${i}-${s.label}`}
                cx={SIZE / 2}
                cy={SIZE / 2}
                r={R}
                stroke={sliceVar(i)}
                strokeDasharray={`${len} ${C - len}`}
                strokeDashoffset={-offset}
                className={`donut-seg${hover ? (hover.i === i ? ' hot' : ' dim') : ''}`}
                onMouseMove={e => {
                  const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                  setHover({ i, x: e.clientX - box.left, y: e.clientY - box.top });
                }}
              />
            );
            offset += len;
            return seg;
          })}
        </g>
        {!loading && <text ref={totalRef} x={SIZE / 2} y={SIZE / 2 - 9} className="donut-total">{format(total)}</text>}
        <text x={SIZE / 2} y={SIZE / 2 + 20} className="donut-caption">{caption}</text>
        {period && <text x={SIZE / 2} y={SIZE / 2 + 40} className="donut-period">{period}</text>}
      </svg>
      {hover && (
        <div className="chart-tip" style={{ left: hover.x, top: hover.y }}>
          <span className="swatch" style={{ background: sliceVar(hover.i) }} />
          <span className="tip-label">{slices[hover.i].label}</span>
          <span className="tip-value">
            {format(slices[hover.i].value)} · {Math.round((slices[hover.i].value / total) * 100)}%
          </span>
        </div>
      )}
    </div>
  );
}

function timeAgo(minutes: number): string {
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} d ago`;
}

const count = (n: number) => n.toLocaleString();

// Cents only matter for small amounts; from $100 up show whole dollars with commas.
const dollars = (n: number) =>
  n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString()}`;

// How hard a goal looks on a placeholder card (a real agent's comes from the runner,
// worked out from how far it is from its goals: runner/goals.ts).
const heatOf = (perDay: number) => (perDay <= 0 ? 0 : perDay <= 150 ? 1 : perDay <= 1000 ? 2 : perDay <= 4000 ? 3 : 4);

export function AgentCard({
  agent,
  range,
  state,
  setState,
  onNavigate,
  openApprovals,
  openRequests,
  decisions,
  dragging,
  onGripDown,
  preview = false,
  onDelete,
  models,
  available = [],
  onModels,
  checks,
  onCheck,
  onGoal,
  onAutoModels,
  onRunNow,
  agencyHeld = false,
  agencyStopped = false,
  loading = false,
  countsLoading = false,
  modelsLoading = false,
  setup,
  pictureSetup = false,
  onOpenRequest,
  viewOnly = false,
  noAi = false,
}: {
  // An organization's member looking at someone else's agent: they see it, only its owner or an admin changes it.
  viewOnly?: boolean;
  noAi?: boolean; // no AI model is connected: nothing can run
  setup?: AgentSetup; // a new agent still in setup: its connectors (AgentSetup.tsx)
  pictureSetup?: boolean; // the help's picture of a new agent: its setup shown on a preview card
  onOpenRequest?: (id: number, reply?: boolean) => void;
  agent: Agent;
  range: TimeRange;
  state: RunState;
  setState: (s: RunState) => void;
  onNavigate: (v: View) => void;
  openApprovals: number;
  openRequests: number;
  decisions: Decisions; // for the dashboard's time frame
  dragging: boolean;
  onGripDown: (e: React.PointerEvent) => void;
  preview?: boolean; // the new-agent reveal: nothing on it is live yet
  onDelete?: () => void; // absent for built-in agents, which can't be deleted
  models?: ModelChoice[]; // up to three, in order (absent: don't show the Model row)
  available?: AvailableModels[];
  onModels?: (next: ModelChoice[]) => void;
  checks?: Checks; // whether each model really works on this account
  onCheck?: (connection: string, model: string) => void;
  onGoal?: (label: string, amount: number, period: Period) => void; // a real agent: save a goal
  onAutoModels?: (on: boolean) => void; // a real agent: its model section's switch
  onRunNow?: () => void; // a real agent: start a run now
  agencyHeld?: boolean; // the whole agency is on standby or stopped: its own controls wait
  agencyStopped?: boolean; // the whole agency is stopped: the card says so
  // Not known yet, so shown as placeholders rather than zeros: its state and
  // numbers (loading), its open requests and approvals, its models.
  loading?: boolean;
  countsLoading?: boolean;
  modelsLoading?: boolean;
}) {
  // The model picker: the right column slides over the pies to make room.
  const cardRef = useRef<HTMLElement>(null);
  // The goal's settings take over the column instead (Goals.tsx); one of the two at a time.
  const [panel, setPanel] = useState<'models' | 'goals' | null>(null);
  const modelsOpen = panel === 'models';
  const goalOpen = panel === 'goals';
  const closeModels = useCallback(() => setPanel(p => (p === 'models' ? null : p)), []);
  // A click anywhere outside the column, or Escape, puts the column back.
  useEffect(() => {
    if (!goalOpen) return;
    const onDown = (e: PointerEvent) => !cardRef.current?.querySelector('.card-side')?.contains(e.target as Node) && setPanel(null);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPanel(null);
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [goalOpen]);
  const slide = useModelSlide(cardRef, modelsOpen, closeModels);
  // The host is offline: it's shown as last seen, nothing on it changes.
  const offline = useOffline();
  const off = preview ? null : offline;
  const DeptIcon = DEPARTMENT_ICON[agent.department];
  // How hard it is being pushed restyles the whole card (fero-0..4 in styles.css).
  // Nobody sets it: it follows the pace its goals call for (runner/goals.ts).
  // How a change looks depends on its direction:
  //   up into Steady/Driven  - effects fade in gently
  //   up into Relentless     - abrupt, with a small side-to-side shake
  //   up into Apocalyptic    - abrupt, with a hard shake
  //   any step down          - everything eases back slowly
  // The fade speed (--tx) must change in the SAME render as the level: CSS
  // transitions use the duration in effect when the styles change, so setting
  // it afterwards (e.g. in an effect) applies the previous change's speed.
  const [level, setLevelState] = useState(agent.ferocity);
  const [tx, setTx] = useState('0.9s');
  const [kick, setKick] = useState<'soft' | 'hard' | null>(null);
  const setLevel = (next: number) => {
    if (next === level) return;
    const up = next > level;
    setTx(!up ? '1.6s' : next >= 3 ? '0s' : '0.9s');
    setKick(up && next >= 3 ? (next === 4 ? 'hard' : 'soft') : null);
    setLevelState(next);
  };
  // Its goals. A real agent's come from the runner; a placeholder's are its output
  // labels, with a number to start from. One just changed shows until the runner's catches up.
  const [typedGoals, setTypedGoals] = useState<Record<string, { amount: number; period: Period }>>({});
  const goalSetAt = useRef(0);
  const [goalShown, setGoalShown] = useState<string | null>(null);
  const goals: AgentGoal[] = (
    agent.goals ??
    agent.output.map(s => {
      const done = Math.round(s.value / 30);
      return { label: s.label.toLowerCase(), amount: Math.max(1, Math.ceil(done * 1.4)), period: 'day' as Period, done, waiting: 0 };
    })
  ).map(g => (g.label in typedGoals ? { ...g, ...typedGoals[g.label] } : g));
  const shownGoal = goals.find(g => g.label === goalShown) ?? goals.find(g => g.amount > 0) ?? goals[0];
  const setGoal = (label: string, amount: number, period: Period) => {
    goalSetAt.current = Date.now();
    setTypedGoals(t => ({ ...t, [label]: { amount, period } }));
    onGoal?.(label, amount, period);
  };
  useEffect(() => {
    if (agent.live && Object.keys(typedGoals).length && Date.now() - goalSetAt.current > 6000) setTypedGoals({});
  }, [agent.live, agent.goals]);
  // Every agent has a goal; one without (an old agent, until the Agency Engineer gives
  // it one) doesn't run, and its card says so.
  const noGoal = !!agent.noGoal && !agent.builtIn;
  // A real agent's level comes from the runner (how many runs a day its goals have it
  // doing); a placeholder's from its goal's size.
  const wanted = agent.live ? agent.ferocity : shownGoal ? heatOf(shownGoal.done >= shownGoal.amount ? 1 : shownGoal.amount) || agent.ferocity : agent.ferocity;
  useEffect(() => {
    if (wanted !== level) setLevel(wanted);
  }, [wanted]);
  useEffect(() => {
    if (!kick) return;
    const t = setTimeout(() => setKick(null), 500);
    return () => clearTimeout(t);
  }, [kick, level]);
  // In setup until first resumed; resuming before everything's connected warns first.
  const inSetup = !!setup && (!preview || pictureSetup) && !agent.builtIn;
  // Everything it needs is connected: it waits for a Start (it never starts by itself).
  const ready = inSetup && setup!.ready && state === 'stopped';
  const startable = ready && !agencyHeld && !viewOnly && !off;
  const [resumeWarn, setResumeWarn] = useState<RunState | null>(null);
  const turn = (to: RunState) => (inSetup && to !== 'stopped' && setup!.items.some(i => !i.connected) ? setResumeWarn(to) : setState(to));
  // Stopping halts an in-flight run; standby lets it finish.
  const last = agent.lastRun;
  const outcome = !last ? 'never' : state === 'stopped' && last.outcome === 'running' ? 'stopped' : last.outcome;
  const output = agent.live ? agent.output : agent.output.map(s => ({ ...s, value: scaleTo(range, s.value) }));
  const cost = agent.live ? agent.cost : agent.cost.map(s => ({ ...s, value: scaleTo(range, s.value, false) }));

  return (
    <article
      ref={cardRef}
      className={`agent-card${modelsOpen ? ` models-open${slide.stacked ? ' stacked' : ''}` : ''}${preview ? ' preview' : ''}${agent.settingUp && !preview ? ' setting-up' : ''} ${loading ? 'loading fero-0 is-active' : `fero-${level} is-${state}${state !== 'active' || noGoal ? ' is-paused' : ''}${noGoal ? ' no-goal' : ''}`}${kick ? ` kick-${kick}` : ''}${dragging ? ' dragging' : ''}`}
      style={{ '--tx': tx, '--shift': `${slide.shift}px` } as React.CSSProperties}
    >
      {inSetup && <SetupBar progress={setup!.progress} />}
      {resumeWarn && (
        <ResumeSetupDialog
          name={agent.name}
          missing={setup!.items.filter(i => !i.connected).map(i => i.name)}
          onCancel={() => setResumeWarn(null)}
          onResume={() => {
            setState(resumeWarn);
            setResumeWarn(null);
          }}
        />
      )}
      {/* Drag handle: centred on the card's left edge. */}
      {!preview && (
      <button className="drag-grip" title="Drag to reorder" aria-label="Drag to reorder" onPointerDown={onGripDown}>
        <GripVertical size={16} />
      </button>
      )}
      {onDelete && !preview && !viewOnly && <CardMenu onDelete={onDelete} why={off} />}
      <div className="card-main">
        <header className="card-head">
          <div className="card-name">
            <DeptIcon size={18} strokeWidth={1.75} className="dept-icon" />
            {/* The pill and counts wrap as one, under the name, never apart. */}
            <div className="card-title">
            <h2>{agent.name}</h2>
            <span className="head-tags">
            {/* The whole agency stopped: every card says so. On standby, one still
                being set up says On standby (set-up waits then too) rather than a
                Setting up that pulses with nothing happening; both go back to Setting
                up when it's resumed. The new-agent reveal shows neither: it's the
                agent as it'll be. */}
            {preview ? null : agencyStopped ? (
              <span className="state-pill stopped">Stopped</span>
            ) : agencyHeld && agent.settingUp ? (
              <span className="state-pill stopped" title="The whole agency is on standby, so its set-up waits. Resume the agency at the top to carry on.">
                On standby
              </span>
            ) : noGoal ? (
              <span className="state-pill stopped" title="It has no goal, so it doesn't run. The Agency Engineer is giving it one - or set it yourself.">
                No goal
              </span>
            ) : (
              agent.settingUp && (
                <span className="state-pill setting-up" title="Being tailored to your organization. It won't run until it's done.">
                  Setting up
                </span>
              )
            )}
            <span className="head-counts">
              <a
                className={`head-count${openRequests ? ' has' : ''}`}
                title={`${openRequests} request${openRequests === 1 ? '' : 's'} waiting on you`}
                onClick={() => onNavigate('requests')}
              >
                <Wrench size={14} strokeWidth={1.75} />
                {countsLoading ? <Skel w={9} h={12} /> : openRequests}
              </a>
              <a
                className={`head-count${openApprovals ? ' has' : ''}`}
                title={`${openApprovals} open approval${openApprovals === 1 ? '' : 's'}`}
                onClick={() => onNavigate('approvals')}
              >
                <CircleCheckBig size={14} strokeWidth={1.75} />
                {countsLoading ? <Skel w={9} h={12} /> : openApprovals}
              </a>
            </span>
            </span>
            </div>
          </div>
          {/* Owners only exist inside an organization. */}
          <div className="card-owner">
            {ACCOUNT.org && (
              <span className="owner-name" title="Owner">
                <User size={13} strokeWidth={1.75} />
                {agent.owner}
              </span>
            )}
            {/* Flash when anyone's decision lands; re-keyed on the time frame so
                switching it (which changes every number) doesn't flash. */}
            {loading ? (
              <Skel w={84} h={12} />
            ) : (
              <span className="decision-counts">
                {/* Over the card's period, which the Approvals page's "today" counts aren't: said on hover. */}
                <FlashCount key={`a-${range}`} outcome="approved" count={decisions.approved} title={`Its actions approved ${rangeLabel(range).toLowerCase()}`} />
                <FlashCount key={`r-${range}`} outcome="rejected" count={decisions.rejected} title={`Its actions rejected ${rangeLabel(range).toLowerCase()}`} />
                <FlashCount key={`e-${range}`} outcome="expired" count={decisions.expired} title={`Its approvals that ran out ${rangeLabel(range).toLowerCase()}`} />
              </span>
            )}
          </div>
          {/* Under the name: what's left to connect (each gone once it's connected). */}
          {inSetup && <SetupList setup={setup!} held={agencyStopped ? 'stopped' : agencyHeld ? 'standby' : null} running={state !== 'stopped'} onOpenRequest={id => onOpenRequest?.(id)} onSuggest={id => onOpenRequest?.(id, true)} onStart={startable ? () => setState('active') : undefined} onStartEarly={!ready && state === 'stopped' && !agencyHeld && !viewOnly && !off ? () => turn('active') : undefined} someoneElse={viewOnly ? agent.owner || 'Its owner' : null} />}
        </header>
        <div className="card-charts">
          {/* Their time frame, as "Runs · this week" says it beside them. */}
          <Donut caption="output" period={rangeLabel(range).toLowerCase()} slices={output} format={count} loading={loading} />
          <Donut caption="cost" period={rangeLabel(range).toLowerCase()} slices={cost} format={dollars} loading={loading} />
        </div>
      </div>

      <aside className={`card-side${goalOpen ? ' goal-open' : ''}`}>
        {/* Everything but the goal's settings: it flies up and out while they're open. */}
        <div className="side-main" {...(goalOpen ? { inert: '' } : {})}>
        <div className="stats">
          <div className="stat-row">
            <div className="stat">
              <span className="stat-label">Runs · {rangeLabel(range).toLowerCase()}</span>
              <span className="stat-value">{loading ? <Skel w={28} h={22} /> : count(agent.live ? agent.runs : scaleTo(range, agent.runs))}</span>
            </div>
            {onRunNow && !preview && (
              <RunNowButton
                running={outcome === 'running'}
                queued={!!agent.queued}
                why={
                  agent.service
                    ? 'It works only when an agent needs it - it has no runs of its own'
                    : off
                      ? off
                      : viewOnly
                      ? `Only ${(agent.builtIn ? 'the owner' : agent.owner || 'its owner')} or an admin can run it`
                      : noAi
                        ? 'No AI model is connected - connect one in Settings > Connectors'
                        : agencyStopped
                      ? 'The agency is stopped'
                      : noGoal
                        ? 'It has no goal yet'
                      : state === 'stopped'
                        ? "It's stopped"
                        : agent.settingUp
                          ? "It's still being set up"
                          : null
                }
                onRun={onRunNow}
              />
            )}
          </div>
          <div className="stat">
            <span className="stat-label">Last run</span>
            <span className="stat-value small">
              {loading ? (
                <Skel w={110} h={14} />
              ) : last ? (
                <>
                  <span className={`outcome ${outcome}`} />
                  {timeAgo(last.minutesAgo)}
                  <span className="muted"> · {outcome}</span>
                </>
              ) : (
                <span className="muted">Not yet</span>
              )}
            </span>
          </div>
        </div>

        {/* Standby (the runner's 'draining') = start nothing itself, finish what's in flight,
            still answer people. Stop = halt now.
            Neutral, not red: Stop is the solid light button, the way a stop control
            reads in a dark UI; Resume takes the attention blue. */}
        {/* Built-ins have none of their own: the agency's Stop covers them. While
            the agency is stopped, every card reads stopped and its own controls wait. */}
        {!agent.builtIn && loading && (
          <div className="controls">
            <span className="skel skel-btn" />
            <span className="skel skel-btn" />
          </div>
        )}
        {!agent.builtIn && !loading && <div className="controls" title={off ?? (viewOnly ? `Only ${(agent.builtIn ? 'the owner' : agent.owner || 'its owner')} or an admin can change this agent` : agencyHeld ? (isAdmin() ? 'The whole agency is stopped or on standby - resume it at the top first' : 'The whole agency is stopped or on standby - the owner or an admin resumes it') : undefined)}>
          <button
            key={state === 'draining' ? 'drain-resume' : 'drain'}
            className={`ctl-btn${state === 'draining' ? ' resume' : ''}`}
            disabled={state === 'stopped' || agencyHeld || viewOnly || !!off}
            onClick={() => turn(state === 'draining' ? 'active' : 'draining')}
          >
            {state === 'draining' ? <Play size={15} /> : <Pause size={15} />}
            {state === 'draining' ? 'Resume' : 'Standby'}
          </button>
          <button
            key={ready ? 'start' : state === 'stopped' ? 'stop-resume' : 'stop'}
            className={`ctl-btn ${ready ? 'resume start' : state === 'stopped' ? 'resume' : 'stop'}`}
            disabled={agencyHeld || viewOnly || !!off}
            onClick={() => (ready ? setState('active') : turn(state === 'stopped' ? 'active' : 'stopped'))}
          >
            {state === 'stopped' ? <Play size={15} /> : <Square size={13} fill="currentColor" />}
            {ready ? 'Start' : state === 'stopped' ? 'Resume' : 'Stop'}
          </button>
        </div>}

        {models && modelsLoading && <span className="skel skel-model" />}
        {models && !modelsLoading && (
          <ModelRow choices={models} available={available} checks={checks} open={panel === 'models'} readOnly={preview || viewOnly} lockedWhy={off} onOpen={() => setPanel(p => (p === 'models' ? null : 'models'))} />
        )}
        {/* Built-ins work when there's work: no goal to set. */}
        {!agent.builtIn &&
          (loading ? (
            <GoalSkeleton />
          ) : (
            <GoalRow goal={shownGoal} pace={agent.pace} open={goalOpen} onOpen={() => setPanel(p => (p === 'goals' ? null : 'goals'))} why={off} stopped={!preview && (state === 'stopped' || agencyStopped)} />
          ))}
        </div>
        {!agent.builtIn && !loading && (
          <GoalSettings
            goals={goals}
            selected={shownGoal?.label ?? null}
            open={goalOpen}
            onPick={setGoalShown}
            onSet={setGoal}
            locked={viewOnly || !!off}
            onNew={preview || viewOnly || off ? undefined : () => onNavigate(`agent:${agent.id}`)}
          />
        )}
      </aside>
      {panel === 'models' && models && onModels && (
        <ModelPanel
          choices={models}
          available={available}
          onChange={onModels}
          checks={checks}
          onCheck={onCheck}
          auto={onAutoModels && !preview ? { on: agent.autoModels !== false, onChange: onAutoModels, why: off ?? (viewOnly ? `Only ${agent.builtIn ? 'the owner' : agent.owner || 'its owner'} or an admin can change this agent` : null) } : undefined}
        />
      )}
    </article>
  );
}

// The card's three-dot menu, top right.
// Starts a run straight away, beside its run count: on standby too (a person
// setting it off), never while it or the agency is stopped - then it's greyed
// and can't be clicked. Spins from the click until the run is under way, and
// while it runs.
// Queued: pressed while the agency already runs as many as it can at once - it starts
// when one finishes (it used to spin ten seconds and look as if nothing happened).
function RunNowButton({ running, queued, why, onRun }: { running: boolean; queued: boolean; why: string | null; onRun: () => void }) {
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (!starting) return;
    if (running || queued) return setStarting(false);
    const t = setTimeout(() => setStarting(false), 10_000);
    return () => clearTimeout(t);
  }, [starting, running, queued]);
  const busy = starting || running || queued;
  return (
    <button
      className={`run-now${busy ? ' busy' : ''}`}
      // Only its first letter lower-cased (the whole reason was: 'no ai model... settings > connectors').
      title={why ? `Run now: ${why.charAt(0).toLowerCase()}${why.slice(1)}` : busy ? (running ? 'Running' : queued ? 'Queued - it starts as soon as one of the agents running now finishes' : 'Starting…') : 'Run now'}
      disabled={!!why || busy}
      onClick={() => {
        setStarting(true);
        onRun();
      }}
    >
      {busy ? <Spinner size={12} /> : <Play size={12} strokeWidth={2} />}
      {running ? 'Running' : queued ? 'Queued' : 'Run now'}
    </button>
  );
}

function CardMenu({ onDelete, why }: { onDelete: () => void; why?: string | null }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  return (
    <div className={`card-menu${open ? ' open' : ''}`} ref={ref}>
      <button className="card-menu-btn" onClick={() => setOpen(o => !o)} aria-label="Agent options" aria-expanded={open} disabled={!!why} title={why ?? undefined}>
        <Ellipsis size={18} />
      </button>
      {open && (
        <div className="card-menu-list" role="menu">
          <button
            role="menuitem"
            className="danger"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
          >
            <Trash2 size={14} strokeWidth={2} />
            Delete agent
          </button>
        </div>
      )}
    </div>
  );
}

const ORDER_KEY = scoped('eaa.dashboardOrder');

// Saved order, with agents not in it (newly added) at the top - the ones
// arriving right now first, in the order they were added.
function loadOrder(arriving: string[]): string[] {
  const ids = AGENTS.map(a => a.id);
  let saved: string[] = [];
  try {
    saved = JSON.parse(localStorage.getItem(ORDER_KEY) ?? '[]') as string[];
  } catch {
    // Storage unavailable - fall back to the default order.
  }
  const kept = saved.filter(id => ids.includes(id) && !arriving.includes(id));
  const fresh = ids.filter(id => !kept.includes(id) && !arriving.includes(id)).reverse();
  return [...arriving.filter(id => ids.includes(id)), ...fresh, ...kept];
}

export function Dashboard({
  range,
  hideBuiltIns = false,
  agency,
  onNavigate,
  approvalCounts,
  requestCounts,
  newDecisions,
  arrivingIds,
  onDeleteAgent,
  agencyReady,
  countsReady,
  onOpenRequest,
  agentsKnown = true,
  newAgentGlow = false,
}: {
  onOpenRequest: (id: number, reply?: boolean) => void; // a setup connector's "Go to request" (reply: Suggest alternative, its reply box ready)
  range: TimeRange;
  hideBuiltIns?: boolean; // the built-ins' cards, off this page only
  agency: AgencyState;
  agencyReady: boolean; // the server has said whether the agency is stopped
  countsReady: boolean; // and what requests and approvals are open
  onNavigate: (v: View) => void;
  approvalCounts: Record<string, number>;
  requestCounts: Record<string, number>;
  newDecisions: Record<string, Decisions>; // since the app opened (yours + live), so in every time frame
  arrivingIds: string[]; // just-created agents: their cards smash in at the top together
  onDeleteAgent: (id: string) => Promise<void>; // removes its files and the agent everywhere
  agentsKnown?: boolean; // the server has said which agents there are (no empty-page flash before)
  newAgentGlow?: boolean; // only the built-ins so far, and an AI works: its New agent pulses yellow
}) {
  // Standby/Stop/Resume you just pressed, shown at once. A real agent follows the
  // runner again a few seconds later, so a change made elsewhere (someone else,
  // another device) reaches this screen.
  const [states, setStates] = useState<Record<string, { state: RunState; at: number }>>({});
  const stateFor = (id: string, l: LiveAgent | undefined): RunState => {
    if (agency === 'stopped') return 'stopped';
    const mine = states[id];
    const own = mine && (!l || Date.now() - mine.at < 6000) ? mine.state : (l?.state ?? 'active');
    return agency === 'standby' && own === 'active' ? 'draining' : own;
  };
  // New agents still in setup: their connectors, stars and progress (AgentSetup.tsx).
  const [setups, setSetups] = useState<Record<string, AgentSetup>>(() => lastSetups);
  useEffect(() => {
    let alive = true;
    const load = () =>
      getSetups()
        .then(s => {
          lastSetups = s;
          if (alive) setSetups(s);
        })
        .catch(() => {});
    void load();
    const stopPoll = every(load, 10_000);
    return () => {
      alive = false;
      stopPoll();
    };
  }, []);
  // Each agent's models, and every model that could be given (docs/model-connections.md).
  const [modelChoices, setModelChoices] = useState<Record<string, ModelChoice[]>>(() => lastModels.choices ?? {});
  const [available, setAvailable] = useState<AvailableModels[]>(() => lastModels.available ?? []);
  const [modelsIn, setModelsIn] = useState(() => !!lastModels.choices && !!lastModels.available);
  useEffect(() => {
    Promise.all([getAgentModels(), getAvailableModels()]).then(([choices, avail]) => {
      lastModels.choices = choices;
      lastModels.available = avail;
      setModelChoices(choices);
      setAvailable(avail);
      setModelsIn(true);
    }, () => {});
  }, [arrivingIds.join(',')]);
  useEffect(() => void (modelsIn && (lastModels.choices = modelChoices)), [modelChoices, modelsIn]);
  useEffect(() => void (modelsIn && (lastModels.available = available)), [available, modelsIn]);
  // Kept in step with the server too: a pack's tailoring picks an agent's models
  // after its card is up, and the server gives built-ins theirs. One you just
  // changed here keeps your pick while it saves.
  const modelsSetAt = useRef<Record<string, number>>({});
  const refreshModels = () =>
    getAgentModels().then(
      all =>
        setModelChoices(prev => {
          const next = { ...all };
          for (const [id, at] of Object.entries(modelsSetAt.current)) if (Date.now() - at < 6000) next[id] = prev[id] ?? [];
          return next;
        }),
      () => {},
    );
  useEffect(() => {
    return every(refreshModels, 8000);
  }, []);
  // What's connected, kept current too: one answer taken while a connection was
  // briefly unreachable otherwise stood until the app was restarted, showing
  // its models as "Not connected" and missing from the picker.
  useEffect(() => {
    const look = () => void getAvailableModels().then(setAvailable, () => {});
    const stopPoll = every(look, 15_000);
    // Connected in Settings (open over this page): the banner goes at once.
    const stopListen = onModelsChanged(look);
    return () => {
      stopPoll();
      stopListen();
    };
  }, []);
  // The moment a card's Setting up pill goes, its tailored models are there to show.
  const settingUp = AGENTS.filter(a => a.settingUp).map(a => a.id).join(',');
  const wasSettingUp = useRef(settingUp);
  useEffect(() => {
    const now = new Set(settingUp.split(','));
    if (wasSettingUp.current.split(',').some(id => id && !now.has(id))) void refreshModels();
    wasSettingUp.current = settingUp;
  }, [settingUp]);
  const { checks, check, loaded: checksIn } = useModelChecks(Object.values(modelChoices).flat(), setAvailable);
  const modelsReady = modelsIn && checksIn;
  // Real agents' state and stats from the runner, refreshed every few seconds.
  // Coming back to the dashboard starts from the last ones seen, so cards don't
  // fade in from placeholders (grey, Chill) as if they'd just changed.
  const [live, setLive] = useState<Record<string, LiveAgent>>(() => lastLive[range] ?? {});
  // Which time frame those are for: until this one's are in, cards wait (a
  // switch never shows the last frame's numbers under the new frame's name).
  const [liveFor, setLiveFor] = useState<TimeRange | null>(() => (lastLive[range] ? range : null));
  useEffect(() => {
    let stop = false;
    const cached = lastLive[range];
    if (cached) {
      setLive(cached);
      setLiveFor(range);
    }
    const load = () =>
      getLiveAgents(Math.max(1, Math.round(rangeDays(range)))).then(l => {
        lastLive[range] = l;
        if (stop) return;
        setLive(l);
        setLiveFor(range);
      }, () => {});
    load();
    const stopPoll = every(load, 4000);
    return () => {
      stop = true;
      stopPoll();
    };
  }, [range, arrivingIds.join(',')]);
  // A placeholder card, or a real one with the runner's numbers.
  const view = (a: Agent): Agent => {
    const l = live[a.id];
    if (!l) return a;
    const minutes = l.lastRun ? Math.max(0, Math.round((Date.now() - l.lastRun.at) / 60_000)) : 0;
    return {
      ...a,
      live: true,
      ferocity: l.ferocity,
      runs: l.runs,
      lastRun: l.running ? { minutesAgo: 0, outcome: 'running' } : l.lastRun && { minutesAgo: minutes, outcome: l.lastRun.outcome },
      output: l.output.map(o => ({ label: o.label, value: o.value })),
      cost: l.cost,
      decisions: l.decisions,
      runsPerDay: l.runsPerDay,
      perRun: l.perRun,
      perRunGuess: l.perRunGuess,
      waitingOnTools: l.waitingOnTools,
      autoModels: l.autoModels,
      goals: l.goals,
      pace: l.pace,
      noGoal: l.noGoal,
      queued: l.queued,
    };
  };
  const changeModels = (id: string, next: ModelChoice[]) => {
    modelsSetAt.current[id] = Date.now();
    setModelChoices(prev => ({ ...prev, [id]: next }));
    setAgentModels(id, next).catch(() => {});
  };
  const [order, setOrder] = useState(() => loadOrder(arrivingIds));
  // An agent that arrives while the dashboard is up (made from the IDE, another
  // device, back after a sync) gets its card too, at the top.
  const agentIds = AGENTS.map(a => a.id).join(',');
  useEffect(() => {
    setOrder(prev => {
      const missing = AGENTS.map(a => a.id).filter(id => !prev.includes(id));
      return missing.length ? [...missing.reverse(), ...prev] : prev;
    });
  }, [agentIds]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Agent | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const deletedCard = useRef<Agent | null>(null);
  // Deleted: the card fades out, then the ones below slide up into its place.
  const confirmDelete = async (agent: Agent) => {
    await onDeleteAgent(agent.id);
    setDeleting(null);
    setRemoving(agent.id);
    window.setTimeout(() => {
      prevTops.current = new Map([...slots.current].map(([k, s]) => [k, s.getBoundingClientRect().top]));
      setRemoving(null);
      setOrder(prev => prev.filter(x => x !== agent.id));
    }, 240);
  };
  // Each card sits in a slot; drag-follow and slide animations transform the
  // slot, never the card, so they don't fight the card's own ferocity animations.
  const slots = useRef(new Map<string, HTMLDivElement>());
  const drag = useRef<{ id: string; grabOffset: number; pointerY: number; translate: number } | null>(null);
  // Visual tops captured just before a reorder, for the slide (FLIP) animation.
  const prevTops = useRef<Map<string, number> | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(order));
    } catch {
      // Storage unavailable - order just won't persist.
    }
  }, [order]);

  // New agents' cards drop in at the top, all at once. The cards below start
  // where they were (shifted up by the new cards' height) and get shoved down
  // at the moment of impact.
  const arrivingKey = arrivingIds.join(',');
  useLayoutEffect(() => {
    const landing = arrivingIds.map(id => slots.current.get(id)).filter((el): el is HTMLDivElement => !!el);
    if (!landing.length) return;
    const gap = parseFloat(getComputedStyle(landing[0].parentElement!).rowGap || '0');
    const shift = landing.reduce((h, el) => h + el.offsetHeight + gap, 0);
    const others = [...slots.current].filter(([id]) => !arrivingIds.includes(id)).map(([, s]) => s);
    for (const o of others) {
      o.style.transition = 'none';
      o.style.transform = `translateY(${-shift}px)`;
    }
    for (const el of landing) el.classList.add('arriving');
    const impact = setTimeout(() => {
      for (const o of others) {
        o.style.transition = 'transform 560ms cubic-bezier(0.25, 1.45, 0.45, 1)';
        o.style.transform = '';
      }
    }, 330);
    const done = setTimeout(() => landing.forEach(el => el.classList.remove('arriving')), 900);
    return () => {
      clearTimeout(impact);
      clearTimeout(done);
    };
  }, [arrivingKey]);

  // Keep the dragged card's top edge exactly where the pointer is holding it.
  const followPointer = () => {
    const d = drag.current;
    const el = d && slots.current.get(d.id);
    if (!d || !el) return;
    const naturalTop = el.getBoundingClientRect().top - d.translate;
    d.translate = d.pointerY - d.grabOffset - naturalTop;
    el.style.transform = `translateY(${d.translate}px)`;
  };

  // After a reorder, slide every other card from where it was to its new slot.
  useLayoutEffect(() => {
    const prev = prevTops.current;
    prevTops.current = null;
    if (prev) {
      for (const [id, el] of slots.current) {
        if (id === drag.current?.id) continue;
        const before = prev.get(id);
        if (before === undefined) continue;
        el.style.transition = 'none';
        el.style.transform = '';
        const delta = before - el.getBoundingClientRect().top;
        if (!delta) continue;
        el.style.transform = `translateY(${delta}px)`;
        el.getBoundingClientRect(); // commit the start position before animating
        el.style.transition = 'transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)';
        el.style.transform = '';
      }
    }
    followPointer();
  }, [order]);

  const startDrag = useCallback((id: string, e: React.PointerEvent) => {
    e.preventDefault();
    const el = slots.current.get(id);
    if (!el) return;
    el.style.transition = 'none';
    drag.current = { id, grabOffset: e.clientY - el.getBoundingClientRect().top, pointerY: e.clientY, translate: 0 };
    setDragId(id);
    document.body.classList.add('dragging-card');
    const scroller = el.closest('.main-body');

    const onMove = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      d.pointerY = ev.clientY;
      if (scroller) {
        const box = scroller.getBoundingClientRect();
        if (ev.clientY < box.top + 60) scroller.scrollBy(0, -14);
        else if (ev.clientY > box.bottom - 60) scroller.scrollBy(0, 14);
      }
      followPointer();

      // The dragged card takes the slot before the first other card whose
      // midpoint is below the dragged card's own centre (layout coordinates,
      // so in-flight slide animations don't confuse it).
      const centre = el.offsetTop + d.translate + el.offsetHeight / 2;
      setOrder(prev => {
        const others = prev.filter(x => x !== id);
        let at = others.length;
        for (let i = 0; i < others.length; i++) {
          const o = slots.current.get(others[i]);
          if (o && centre < o.offsetTop + o.offsetHeight / 2) {
            at = i;
            break;
          }
        }
        const next = [...others.slice(0, at), id, ...others.slice(at)];
        if (next.every((x, i) => x === prev[i])) return prev;
        prevTops.current = new Map([...slots.current].map(([k, s]) => [k, s.getBoundingClientRect().top]));
        return next;
      });
    };
    const onUp = () => {
      // Drop: glide the card from wherever it is into its slot.
      el.style.transition = 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)';
      el.style.transform = '';
      drag.current = null;
      setDragId(null);
      document.body.classList.remove('dragging-card');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  return (
    <div className="dashboard">
      {/* No AI connected: nothing can run, which the cards alone only hinted at ("No model"). */}
      {modelsReady && !available.some(c => c.models.length > 0) && (
        <div className="dash-no-ai">
          <ConnectModel title="No AI model is connected, so no agent can run." />
        </div>
      )}
      {/* Nothing on the page (no agents, or only the hidden built-ins): say so, centred like the other pages' empty states (New agent is in the header). */}
      {agentsKnown && !order.some(id => { const f = AGENTS.find(x => x.id === id); return f && !(hideBuiltIns && f.builtIn); }) && (
        <div className="dash-empty">No agents here yet</div>
      )}
      {order.map(id => {
        // Gone from AGENTS already: its slot just plays its exit.
        const found = AGENTS.find(x => x.id === id) ?? (removing === id ? deletedCard.current : undefined);
        if (!found) return null;
        if (hideBuiltIns && found.builtIn) return null;
        const a = view(found);
        const l = live[a.id];
        const loading = liveFor !== range || !agencyReady;
        return (
          <div
            key={a.id}
            className={`card-slot${dragId === a.id ? ' lifted' : ''}${removing === a.id ? ' removing' : ''}`}
            ref={el => (el ? slots.current.set(a.id, el) : slots.current.delete(a.id))}
          >
            <AgentCard
              // Remounted when its data arrives, so it starts at its real level and
              // state instead of fading there from the placeholders.
              key={loading ? 'loading' : 'ready'}
              loading={loading}
              countsLoading={!countsReady}
              modelsLoading={!modelsReady}
              agent={a}
              range={range}
              state={stateFor(a.id, l)}
              agencyHeld={agency !== 'active'}
              agencyStopped={agency === 'stopped'}
              setState={s => {
                setStates(prev => ({ ...prev, [a.id]: { state: s, at: Date.now() } }));
                // Refused (or the host didn't take it): back to what the runner says, not shown as done.
                if (l)
                  setAgentRunner(a.id, { state: s }).catch(() =>
                    setStates(prev => {
                      const { [a.id]: _gone, ...rest } = prev;
                      return rest;
                    }),
                  );
              }}
              onNavigate={onNavigate}
              openApprovals={approvalCounts[a.id] ?? 0}
              openRequests={requestCounts[a.id] ?? 0}
              decisions={l ? a.decisions : {
                approved: scaleTo(range, a.decisions.approved) + (newDecisions[a.id]?.approved ?? 0),
                rejected: scaleTo(range, a.decisions.rejected) + (newDecisions[a.id]?.rejected ?? 0),
                expired: scaleTo(range, a.decisions.expired) + (newDecisions[a.id]?.expired ?? 0),
              }}
              dragging={dragId === a.id}
              onGripDown={e => startDrag(a.id, e)}
              onDelete={a.builtIn ? undefined : () => setDeleting(a)}
              models={modelChoices[a.id] ?? []}
              available={available}
              onModels={next => changeModels(a.id, next)}
              checks={checks}
              onCheck={check}
              onGoal={l ? (label, amount, period) => setAgentRunner(a.id, { goal: { label, amount, period } }).catch(() => {}) : undefined}
              onAutoModels={l ? on => setAgentRunner(a.id, { autoModels: on }).catch(() => {}) : undefined}
              onRunNow={l ? () => runNow(a.id).catch(() => {}) : undefined}
              setup={setups[a.id]}
              onOpenRequest={onOpenRequest}
              viewOnly={!!currentOrg() && !isAdmin() && (a.builtIn || a.ownerId !== myAccountId())}
              noAi={modelsReady && !available.some(c => c.models.length > 0)}
            />
          </div>
        );
      })}
      {deleting && (
        <DeleteAgentDialog
          agent={deleting}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            deletedCard.current = deleting;
            return confirmDelete(deleting);
          }}
        />
      )}
    </div>
  );
}
