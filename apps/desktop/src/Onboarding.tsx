import { useEffect, useRef, useState } from 'react';
import { useMoreBelow } from './moreBelow';
import { checkModel, getAvailableModels, getOnboarded, setOnboarded, type AvailableModels } from './builder';
import { ConnectionTests, Crayon, ModelConnectors, type ConnectionTestState } from './ModelConnectors';
import { BusyLabel } from './Busy';
import { every } from './poll';
import { getAssistantMcp } from './account';
import { ASSISTANT_APPS, useConnectAssistant, type AssistantResult } from './assistants';

// The first thing a new install shows: who we are, then two steps.
//   1. The one step nothing works without - an AI model (a plan you already pay
//      for, or an API key). Next once one's connected and has really answered a
//      test request (connected isn't working: a plan's program missing, a key with
//      no credit); Skip goes on to step 2 (agents later say what's missing) -
//      with no working AI yet, after saying what that means.
//   2. Connect your AI assistant (assistants.tsx): your agencies in Claude, Cursor
//      or VS Code, which is how most people use them. Done once one's connected;
//      Skip if not now (it's in Settings > Connectors too); Back to the models.
// Once the dashboard opens it's never shown again on this computer.

const KEY = 'eaa.onboarded';
export const onboarded = () => {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return true;
  }
};
const remember = () => {
  try {
    localStorage.setItem(KEY, '1');
  } catch {
    // Storage unavailable: the agency still knows (below).
  }
};

// Whether your own agency opens on this screen. The window's flag alone wasn't
// enough: a window that lost its storage showed it again over an agency whose
// agents were already working. So the agency says too (GET /api/settings/onboarded:
// the last step's Done or Skip pressed, or it has agents of its own or has run
// anything), and a window that has the flag tells an agency that doesn't know yet
// (an older install).
// The agency not answering: shown, as before (nothing works without it anyway).
export async function needsOnboarding(): Promise<boolean> {
  if (onboarded()) {
    void setOnboarded().catch(() => {});
    return false;
  }
  try {
    if (!(await getOnboarded())) return true;
  } catch {
    return true;
  }
  remember();
  return false;
}

// The model a connection is tested with: a small, quick one when it has one.
const QUICK = /mini|nano|flash|haiku|small|lite|fast/i;
const testModel = (c: AvailableModels) => c.models.find(m => QUICK.test(m)) ?? c.models[0];

type Test = { state: 'testing' } | { state: 'ok' } | { state: 'failed'; reason: string };

// Each connected AI, tested once (again if what it has changes: reconnected).
function useModelTests() {
  const [connected, setConnected] = useState<AvailableModels[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [tests, setTests] = useState<Record<string, Test>>({});
  useEffect(() => {
    let live = true;
    const look = () =>
      getAvailableModels().then(a => {
        if (!live) return;
        setConnected(a.filter(c => c.models.length > 0));
        setLoaded(true);
      }, () => {});
    look();
    const stopPoll = every(look, 3000);
    return () => {
      live = false;
      stopPoll();
    };
  }, []);
  const signature = connected.map(c => `${c.connection}:${c.models.join(',')}`).join('|');
  const [tested, setTested] = useState<Record<string, string>>({});
  useEffect(() => {
    for (const c of connected) {
      const sig = c.models.join(',');
      if (tested[c.connection] === sig) continue;
      setTested(t => ({ ...t, [c.connection]: sig }));
      setTests(t => ({ ...t, [c.connection]: { state: 'testing' } }));
      checkModel(c.connection, testModel(c), true).then(
        ({ check }) => setTests(t => ({ ...t, [c.connection]: check.ok ? { state: 'ok' } : { state: 'failed', reason: check.reason ?? "It didn't answer." } })),
        e => setTests(t => ({ ...t, [c.connection]: { state: 'failed', reason: (e as Error).message } })),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);
  const current = connected.map(c => ({ c, test: tests[c.connection] ?? ({ state: 'testing' } as Test) }));
  return {
    ok: current.some(x => x.test.state === 'ok'),
    // For the rows' badges (ModelConnectors' ConnectionTests): Connecting until it answers.
    rows: { loaded, states: Object.fromEntries(current.map(x => [x.c.connection, x.test.state])) as Record<string, ConnectionTestState> },
    testing: current.some(x => x.test.state === 'testing'),
    failed: current.flatMap(x => (x.test.state === 'failed' ? [{ name: x.c.name, reason: x.test.reason }] : [])),
  };
}

// Skipping with no AI that works: nothing can run, so say so first.
function SkipDialog({ onCancel, onSkip }: { onCancel: () => void; onSkip: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);
  return (
    <div className="confirm-scrim" onMouseDown={e => e.target === e.currentTarget && onCancel()}>
      <div className="confirm" role="alertdialog" aria-labelledby="skip-title" aria-describedby="skip-body">
        <h2 id="skip-title">Skip without an AI model?</h2>
        <p id="skip-body">
          Nothing runs without one: you can't build agents, and the built-in agents can't start. You can connect one any time in Settings, under
          Connectors. Joining an existing team? Skip anyway - your team's AI does the work there.
        </p>
        <div className="confirm-actions">
          <button className="confirm-cancel" onClick={onCancel}>
            Go back
          </button>
          <button className="confirm-resume" onClick={onSkip}>
            Skip anyway
          </button>
        </div>
      </div>
    </div>
  );
}

// Step 2's rows: each AI app, its Connect button, and under it what happened
// when that was pressed (Claude Desktop open: Restart, which closes it first).
function AssistantRow({
  app,
  result,
  busy,
  connect,
}: {
  app: (typeof ASSISTANT_APPS)[number];
  result?: AssistantResult;
  busy: string | null;
  connect: (app: string, restart?: boolean) => void;
}) {
  const restart = result?.kind === 'restart';
  const label = restart ? `Restart ${app.name}` : result?.kind === 'done' || result?.kind === 'asked' ? 'Connect again' : 'Connect';
  const spinning = busy === app.id;
  return (
    <div className="mrow" data-assistant={app.id}>
      <div className="srow2">
        <div className="srow2-text mrow-text">
          <span className="mlogo">{app.logo}</span>
          <span>
            <span className="srow2-label">
              {app.name}
              {result?.kind === 'done' && <span className="mconnected">Connected</span>}
              {result?.kind === 'asked' && <span className="mconnected asked">Opened in {app.name}</span>}
            </span>
            <span className="srow2-sub">{app.what}</span>
          </span>
        </div>
        <div className="srow2-control">
          <button
            className={`sbtn${restart ? ' primary' : ''}${spinning ? ' spinning' : ''}`}
            disabled={!!busy}
            aria-busy={spinning}
            onClick={() => connect(app.id, restart)}
          >
            <BusyLabel busy={spinning} busyText={restart ? 'Restarting' : 'Connecting'}>
              {label}
            </BusyLabel>
          </button>
        </div>
      </div>
      {result && <p className={`onboarding-said ${result.kind === 'error' ? 'custom-error' : 'sint-help'}`}>{result.text}</p>}
    </div>
  );
}

function AssistantStep({ busy, results, connect }: ReturnType<typeof useConnectAssistant>) {
  // The address itself, for an MCP app that isn't listed.
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => void getAssistantMcp().then(r => setUrl(r.url), () => {}), []);
  const copy = () =>
    url &&
    navigator.clipboard?.writeText(url).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }, () => {});
  return (
    <>
      <div className="sgroup">
        <h3>Your AI assistant</h3>
        <p className="slead">Works on this computer while this app is open. You can also do this later, in Settings under Connectors.</p>
        {ASSISTANT_APPS.map(a => (
          <AssistantRow key={a.id} app={a} result={results[a.id]} busy={busy} connect={connect} />
        ))}
        {url && (
          <div className="onboarding-address">
            <span className="srow2-sub">Another MCP app? Add this address:</span>
            <input className="srow2-input" readOnly value={url} aria-label="MCP address" spellCheck={false} onFocus={e => e.currentTarget.select()} />
            <button className="sbtn" onClick={copy}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        )}
      </div>
      <div className="mtip onboarding-assistant-tip">
        <Crayon shaft="M57 46 C 32 49, 17 40, 20 8" head="M11 19 C 14 15, 17 11, 20 6 C 23 11, 26 15, 30 19" />
        <p className="mtip-text">
          <b>THEN:</b> just ask it, like "make me an agent that answers my support emails"
        </p>
      </div>
    </>
  );
}

// Where you are: one dot per step, the current one long.
function Steps({ step }: { step: Step }) {
  return (
    <span className="onboarding-steps" role="img" aria-label={`Step ${step === 'models' ? 1 : 2} of 2`}>
      <span className={step === 'models' ? 'on' : ''} />
      <span className={step === 'assistant' ? 'on' : ''} />
    </span>
  );
}

// The motion (styles.css, .onboarding): arriving, the logo flies in from the left
// and the rest fades up after it; a connected AI's badge says Connecting, grey and
// pulsing, until its test answers (no celebration when it does); between the
// steps the page flies out (left going forward, right going back) and the next
// one in from the other side, the logo and title staying still; Done (or Skip) on
// the last step launches the logo off to the right and the dashboard opens behind
// it (App.tsx). Reduced motion: none of it.
const LAUNCH_MS = 650;
const ARRIVE_MS = 1400;
const TURN_OUT_MS = 300;
const TURN_IN_MS = 600;
type Step = 'models' | 'assistant';
type Turn = { dir: 'forward' | 'back'; phase: 'out' | 'in' };
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function Onboarding({ onDone }: { onDone: () => void }) {
  const { ok, rows, testing, failed } = useModelTests();
  const assistant = useConnectAssistant();
  // Connected, or its install asked for (Cursor, VS Code: Install is clicked there).
  const assistantOk = Object.values(assistant.results).some(r => r.kind === 'done' || r.kind === 'asked');
  const [step, setStep] = useState<Step>('models');
  const [turn, setTurn] = useState<Turn | null>(null);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach(t => window.clearTimeout(t)), []);
  const [skipping, setSkipping] = useState(false);
  const [launching, setLaunching] = useState(false);
  // Arriving: on for its length, then off (left on, any later animation change replayed it).
  const [arriving, setArriving] = useState(true);
  useEffect(() => {
    const t = window.setTimeout(() => setArriving(false), ARRIVE_MS);
    return () => window.clearTimeout(t);
  }, []);
  const root = useRef<HTMLDivElement>(null);
  // What continues under the Skip / Next bar: a fade says so.
  const body = useRef<HTMLDivElement>(null);
  const moreBelow = useMoreBelow(body);
  const done = () => {
    remember();
    void setOnboarded().catch(() => {});
    onDone();
  };
  // Done: the logo launches off to the right, then the app opens behind it.
  const launch = () => {
    if (launching || turn) return;
    if (still()) return done();
    setLaunching(true);
    timers.current.push(window.setTimeout(done, LAUNCH_MS));
  };
  // To the other step: this one slides out, then the next slides in.
  const go = (to: Step) => {
    if (launching || turn || to === step) return;
    const dir = to === 'assistant' ? 'forward' : 'back';
    const swap = () => {
      setStep(to);
      body.current?.scrollTo({ top: 0 });
    };
    if (still()) return swap();
    setArriving(false);
    setTurn({ dir, phase: 'out' });
    timers.current.push(
      window.setTimeout(() => {
        swap();
        setTurn({ dir, phase: 'in' });
      }, TURN_OUT_MS),
      window.setTimeout(() => setTurn(null), TURN_OUT_MS + TURN_IN_MS),
    );
  };
  const ready = step === 'models' ? ok : assistantOk;
  const turning = turn ? ` turn-${turn.dir} turn-${turn.phase}` : '';
  return (
    <div className={`onboarding${arriving ? ' arriving' : ''}${ready ? ' ready' : ''}${launching ? ' launching' : ''}${turning}`} ref={root}>
      <div className={`onboarding-body${moreBelow ? ' more-below' : ''}`} ref={body}>
        <header className="onboarding-head">
          {/* The logo, as on extremely.agency (extremely-agency-site/logo.svg). */}
          <svg className="onboarding-logo" viewBox="-42 0 164 96" role="img" aria-label="Extremely Autonomous Agents logo">
            <polygon fill="#3f7bd6" points="2,32 56,50 2,68 24,50" />
            <polygon fill="#e5484d" points="-40,8 120,44 44,78 78,50" />
          </svg>
          <h1 className="onboarding-title">
            EXTREMELY <span>Autonomous Agents</span>
          </h1>
          {step === 'models' ? (
            <p className="onboarding-lead">Connect an AI model to start: a plan you already pay for, or an API key.</p>
          ) : (
            <p className="onboarding-lead">Now connect your AI assistant, and build agents, give them tasks and approve their work right from it.</p>
          )}
        </header>
        <div className="onboarding-models ssection">
          {step === 'models' ? (
            <ConnectionTests.Provider value={rows}>
              <ModelConnectors />
            </ConnectionTests.Provider>
          ) : (
            <AssistantStep {...assistant} />
          )}
        </div>
      </div>
      {step === 'models' ? (
        <footer className="onboarding-foot">
          <Steps step={step} />
          {!ok && !testing && failed.length > 0 && <p className="onboarding-failed">{failed.map(f => `${f.name} didn't work: ${f.reason}`).join(' ')}</p>}
          {/* With one working there's nothing to skip: Skip and Next did the same thing. */}
          {/* Someone joining a teammate's organization needs no AI of their own: Skip is their way in. */}
          {!ok && (
            <span className="onboarding-team-tip">
              <span className="mtip-text">Joining an existing team? Skip this and sign in</span>
              <Crayon className="onboarding-team-arrow" viewBox="0 0 60 50" shaft="M57 30 C 44 21, 26 20, 8 28" head="M17 19 C 14 22, 11 25, 6 29 C 11 32, 14 34, 18 38" />
            </span>
          )}
          {!ok && (
            <button className="sbtn onboarding-skip" onClick={() => setSkipping(true)}>
              Skip
            </button>
          )}
          <button className="sbtn primary onboarding-next" disabled={!ok} onClick={() => go('assistant')}>
            <BusyLabel busy={!ok && testing} busyText="Testing">
              Next
            </BusyLabel>
          </button>
        </footer>
      ) : (
        <footer className="onboarding-foot">
          <Steps step={step} />
          <button className="sbtn onboarding-back" onClick={() => go('models')}>
            Back
          </button>
          {!assistantOk && (
            <button className="sbtn onboarding-skip" onClick={launch}>
              Skip
            </button>
          )}
          <button className="sbtn primary onboarding-next" disabled={!assistantOk} onClick={launch}>
            Done
          </button>
        </footer>
      )}
      {skipping && (
        <SkipDialog
          onCancel={() => setSkipping(false)}
          onSkip={() => {
            setSkipping(false);
            go('assistant');
          }}
        />
      )}
    </div>
  );
}
