import { DUE_SOON_MS, dueText, parseDue } from './task-due.js';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, relative, sep } from 'node:path';
import { CATALOG, CONNECT_LABEL, type Tier } from '../catalog.js';
import { FLEET_ENGINEER, realName, type AgentDef } from './agent.js';
import { all, getSetting, one, run } from './db.js';
import { readMeta } from '../files.js';
import { loadPerson } from '../org.js';
import { APOCALYPTIC, parallelSlots } from './ferocity.js';
import { paceFor } from './goals.js';
import { remember } from './memory.js';
import { SELF_SETTINGS } from './selfsettings.js';
import type { Call, ToolImage, ToolSpec } from './providers.js';
import { DATA_DIR } from '../paths.js';
import { hasIntegration, integrationsLoaded, repairingConnectionOf } from '../integrations/index.js';
import { paceMine, queueMine, scheduleMine } from './action-queue.js';
import { callEnded, callStarted, callTimeoutMs, toolTimedOut, withTimeout } from './watchdog.js';

// The tools a run can call (docs/runner.md). Built-in agency tools work for
// every agent; integration tools (web, email, GitHub...) are added one area
// at a time. A tool the agent holds that isn't working yet is left out of the
// run and named in its tool status, so it isn't tried.
//
// Around every call the runner applies:
//   - tiers: T2 is queued for a person's decision and the agent carries on
//   - natural limits: a call past one is refused with a pointer to other work
//   - output counting toward the floor: attempts count (done, failed, or
//     queued for approval); refused calls never do

export type RunCtx = {
  agent: AgentDef;
  runId: string;
  level: number;
  // One of several runs of itself at once (ops.start_parallel_run): it doesn't start more.
  parallel?: boolean;
  now: () => number;
  // The ids of every agent it can hand work to.
  fleet: () => Promise<{ id: string; name: string }[]>;
  // Books another agent's run (a handoff); set by the runner.
  wake: (agentId: string, trigger: string, task: string) => void;
  // The person whose message this run answers (the Agency Engineer acts for them).
  person?: string | null;
  // Running what a person approved, after the run that queued it.
  approved?: boolean;
  // The run was stopped: a tool that waits (signed_in_browser.wait_for_person) stops waiting.
  signal?: AbortSignal;
};

type Impl = (args: Record<string, unknown>, ctx: RunCtx) => Promise<string> | string;
// ready: whether it can be used right now (an integration's tool: whether one
// that provides it is connected). Missing means always.
// preview: for a T2 tool, facts to add to what the person approves (the code a
// plugin will run, say) - stored with the call, and handed to impl when it runs.
// granted: for a T2 tool, whether a person's approval already covers this call (the
// rest of a job they approved: browser.ts) - it runs, logged, instead of queueing.
// media: a tool whose answer is a picture as well (a browser screenshot): run instead
// of impl when the agent calls it, its images handed to the model with the text
// (providers.ts says which models get them; the text says where it's saved, for the
// rest). impl is the same answer, text only (an approved call, tests).
type ToolDef = {
  id: string;
  tier: Tier;
  description: string;
  schema: Record<string, unknown>;
  impl: Impl;
  media?: (args: Record<string, unknown>, ctx: RunCtx) => Promise<{ text: string; images: ToolImage[] }>;
  ready?: () => boolean;
  preview?: (args: Record<string, unknown>, ctx: RunCtx) => Promise<Record<string, unknown>>;
  granted?: (args: Record<string, unknown>, ctx: RunCtx) => Promise<boolean> | boolean;
};

export type Wake = (agentId: string, trigger: string, task: string) => void;

// Where a new request goes first: the Agency Conductor (conductor.ts) sets this;
// without it, straight to the Agency Engineer.
let router: ((requestId: number, wake: Wake) => Promise<void>) | null = null;
export const setRequestRouter = (fn: typeof router) => void (router = fn);

// A request goes to the Agency Conductor, which hands it to a related agent or to the
// Agency Engineer (docs/requests.md); direct: straight to the engineer (a tool
// the builder invented - always the engineer's). The engineer's own requests
// go to a person.
// A request asking a person to approve or sign something off. Never filed:
// approvals happen only on approval cards (the action itself, queued with the
// tool that does it). A request is for what an agent can't get - a tool, access,
// a decision only a person can make - never a second, wordier approval.
export const APPROVAL_ASK =
  /^(?:[^:]{1,40}:\s*)?(?:please\s+)?(?:approve|sign[- ]?off|okay|ok|green[- ]?light|give (?:the )?go[- ]ahead)\b|\b(?:your|an?|the) (?:approval|sign[- ]?off|go[- ]ahead|green[- ]?light) (?:on|for|of|to)\b|\bapprove (?:the|my|this|our)\b|\bsign (?:it |this |them )?off\b/i;
export const NOT_AN_APPROVAL =
  "Not filed: approvals never go in requests. Queue the action itself with the tool that does it - its approval card is where the person signs it off, with your summary of what it is and why it's good. No tool does it? Request that tool (what it should do), not the approval. Meanwhile carry on with other work.";

export function fileRequest(
  agentId: string,
  runId: string | null,
  r: { what: string; why: string; evidence?: string | null; expected_effect?: string | null; service?: string },
  now: number,
  wake: Wake,
  direct = false,
): number {
  const toEngineer = agentId !== FLEET_ENGINEER;
  const joins = toEngineer && r.service && CONNECTION_ASK.test(r.what) ? sharedConnectionRequest(agentId, r.service) : null;
  const id = Number(
    run(
      'INSERT INTO requests (agent_id, run_id, what, why, evidence, expected_effect, created_at, stage, service, joined_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      agentId,
      runId,
      // Whole, as the agent wrote it: how long is the agent's judgement (its instructions
      // ask for short), and a cut-off request lost the very detail the person needed.
      r.what,
      r.why,
      r.evidence || null,
      r.expected_effect || null,
      now,
      joins ? 'joined' : toEngineer ? 'engineer' : 'person',
      r.service ?? null,
      joins,
    ).lastInsertRowid,
  );
  // Joined another agent's: that one is being worked on, so nobody is woken for this one.
  if (!toEngineer || joins) return id;
  if (router && !direct) void router(id, wake);
  else wake(FLEET_ENGINEER, 'request', `Request #${id} from ${agentId}: ${r.what.slice(0, 300)}`);
  return id;
}

// One request per connection (decided 2026-11-02). Two agents needing the same
// service (both need Square, both need Gmail) filed one "Connect Square" each, and
// the Agency Engineer wrote "same as request #6" on the second - a request its
// person, in an organization, may not even be able to see. Now the second joins the
// first: one card, listing every agent waiting on it (api.ts), and connecting it
// once settles it for all (settleJoined, below). Each keeps its own row with
// its own reason. Within one agency, which is one organization's.
const CONNECTION_ASK = /^(Connect|Set up) (?!.* events$)/;
export function sharedConnectionRequest(agentId: string, service: string): number | null {
  return (
    one<{ id: number }>(
      "SELECT id FROM requests WHERE status = 'open' AND joined_to IS NULL AND service = ? AND agent_id NOT IN (?, ?) AND (what LIKE 'Connect %' OR what LIKE 'Set up %') AND what NOT LIKE '% events' ORDER BY id LIMIT 1",
      service,
      agentId,
      FLEET_ENGINEER,
    )?.id ?? null
  );
}

// Joined requests whose request is settled. Done: so are they, with its answer, and
// their agents are woken to use it. Turned down or withdrawn (its agent deleted):
// that was about its agent, not theirs - the first of them carries the ask on, to
// the Agency Engineer, and the rest join that one. Run every tick (scheduler.ts).
export function settleJoined(wake: Wake, now = Date.now()): number[] {
  const rows = all<{ id: number; agent_id: string; what: string; lead: number; status: string; answer: string | null }>(
    "SELECT j.id, j.agent_id, j.what, p.id AS lead, p.status, p.answer FROM requests j JOIN requests p ON p.id = j.joined_to WHERE j.status = 'open' AND p.status != 'open' ORDER BY j.id",
  );
  const next = new Map<number, number>();
  for (const r of rows) {
    if (r.status === 'done') {
      const answer = r.answer?.trim() || 'Done.';
      run("UPDATE requests SET status = 'done', answer = ?, answered_at = ?, stage = NULL WHERE id = ?", answer, now, r.id);
      wake(r.agent_id, 'request done', `Request #${r.id} is answered: ${answer}`);
      continue;
    }
    const lead = next.get(r.lead);
    if (lead) {
      run('UPDATE requests SET joined_to = ? WHERE id = ?', lead, r.id);
      continue;
    }
    next.set(r.lead, r.id);
    run("UPDATE requests SET joined_to = NULL, stage = 'engineer' WHERE id = ?", r.id);
    wake(FLEET_ENGINEER, 'request', `Request #${r.id} from ${r.agent_id}: ${r.what.slice(0, 300)}`);
  }
  return rows.map(r => r.id);
}

// What a person calls a tool's service: "a CRM (HubSpot, Zoho, Salesforce)", "Ads".
// For an agent whose instructions name exactly one of the examples, that one -
// "Xero", not "accounting (Xero, QuickBooks)" - so the Agency Engineer builds the
// service the organization uses, not every example.
export const ACRONYMS = new Set(['seo', 'crm', 'api', 'aws', 'gcp', 'sql', 'sms', 'cdn', 'dns', 'erp', 'kpi', 'mcp', 'cms', 'ssl', 'tls', 'url', 'pdf', 'csv', 'llm']);
export function serviceLabel(server: string, agentId?: string) {
  // A server the builder made up ("search_console") reads as words, not an id -
  // acronyms as acronyms ("seo" is SEO, not "Seo"; "app" stays App).
  const label =
    CONNECT_LABEL[server] ??
    CATALOG.find(s => s.server === server)?.what ??
    server
      .split(/[_-]+/)
      .filter(Boolean)
      .map(w => (w.length <= 2 || ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(' ');
  const options = /\(([^)]+)\)\s*$/.exec(label)?.[1].split(/,|\bor\b|\band\b/).map(o => o.trim()).filter(Boolean);
  if (!agentId || !options?.length) return label;
  let charter = '';
  try {
    charter = readFileSync(join(DATA_DIR, 'agents', agentId, 'CHARTER.md'), 'utf8').toLowerCase();
  } catch {
    return label;
  }
  // As a word: "GA" isn't in "against" (every charter "named" both, so none got one).
  const named = options.filter(o => new RegExp(`\\b${o.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(charter));
  return named.length === 1 ? named[0] : label;
}

// Tools it holds that need a service nobody has connected, one request per
// service, to the Agency Engineer: it walks a person through connecting one
// that exists (Gmail) and builds one that doesn't (a CRM). So the
// run's "they're being connected" is true. Not again while one is open, or for
// a week after a person turned one down; closed once the service is connected.
// Returns what it filed.
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export function requestConnections(agentId: string, agentName: string, tiers: Record<string, Tier>, now: number, wake: Wake): string[] {
  const groups = new Map<string, { label: string; what: string; names: string[]; ready: boolean; exists: boolean }>();
  const server = (g: { label: string }) => [...groups].find(([, x]) => x === g)?.[0];
  for (const id of Object.keys(tiers)) {
    if (LEGACY.has(id) || FAMILIES[id] || BUILTIN_IDS.has(id)) continue;
    const [server, ...rest] = id.split('.');
    const area = CATALOG.find(s => s.server === server);
    const t = REGISTERED.get(id);
    const known = area?.tools.find(x => x.name === rest.join('.'));
    if (!known && !t) continue; // its builder's own invention: requestWhatsMissing asks for it to be built
    const ready = !!t && (t.ready?.() ?? true);
    const label = serviceLabel(server, agentId);
    const g = groups.get(server) ?? { label, what: '', names: [], ready: true, exists: true };
    g.names.push(known?.does ?? (t?.description.split(/[.\n]/)[0] || id));
    g.ready &&= ready;
    // Listed in Settings > Connectors but not signed in yet (Square's sign-in finds its own
    // tools): it exists - "nothing here connects to it" was wrong.
    g.exists &&= !!t || hasIntegration(server);
    g.what = g.exists ? `Connect ${label}` : `Set up ${label}`;
    groups.set(server, g);
  }
  const filed: string[] = [];
  const mine = all<{ id: number; what: string; status: string; answered_at: number | null; service: string | null }>(
    "SELECT id, what, status, answered_at, service FROM requests WHERE agent_id = ? AND (what LIKE 'Connect %' OR what LIKE 'Set up %')",
    agentId,
  );
  for (const g of groups.values()) {
    // Set up then Connect: the same ask, once the Agency Engineer has drafted it.
    // By service, not only title: when how it's named changed ("analytics (PostHog,
    // GA)" to "PostHog"), every run filed it again - 74 times in 20 minutes.
    const same = mine.filter(r => r.service === server(g) || r.what === `Connect ${g.label}` || r.what === `Set up ${g.label}`);
    if (g.ready) {
      for (const r of same.filter(r => r.status === 'open'))
        run("UPDATE requests SET status = 'done', answer = 'Connected.', answered_at = ?, delivered_at = ?, stage = NULL WHERE id = ?", now, now, r.id);
      continue;
    }
    if (same.some(r => r.status === 'open' || (r.status === 'rejected' && (r.answered_at ?? 0) > now - 7 * 86_400_000))) continue;
    // In the agent's own words - it's asking, even before its first run.
    const uses = g.names.slice(0, 6).map(lower).join('; ') + (g.names.length > 6 ? `; and ${g.names.length - 6} more` : '');
    fileRequest(
      agentId,
      null,
      g.exists
        ? { what: g.what, why: `I need ${g.label} connected to do my job. I'd use it to: ${uses}.`, service: server(g) }
        : { what: g.what, why: `I need ${g.label} to do my job. I'd use it to: ${uses}. Nothing here connects to it yet.`, service: server(g) },
      now,
      wake,
      true,
    );
    filed.push(g.what);
  }
  return filed;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const str = (description: string) => ({ type: 'string', description });

export const WORKSPACES = join(DATA_DIR, 'workspaces');
const MAX_FILE = 200_000;

// A path inside the agent's own workspace, or an error.
export function inWorkspace(agentId: string, path: unknown): string {
  const p = String(path ?? '').trim().replace(/\\/g, '/');
  if (!p || p.startsWith('/') || /^[a-z]:/i.test(p)) throw new Error('Give a relative path, like "ideas/2026-11.md".');
  const root = join(WORKSPACES, agentId);
  const full = normalize(join(root, p));
  if (relative(root, full).startsWith('..') || full === root) throw new Error('That path is outside your workspace.');
  return full;
}

// A task handed over, or its result: whole, or refused - never cut short in silence
// (a 54-suburb list cut at 4,000 characters reached Paid Ads half there, and
// Market Research ended up numbering its hand-offs to tell).
export const MAX_TASK_TEXT = 30_000;
const wholeTask = (text: string, what: string) => {
  if (text.length > MAX_TASK_TEXT)
    throw new Error(`Too long (${text.length.toLocaleString()} characters; up to ${MAX_TASK_TEXT.toLocaleString()}): split the ${what} into parts and send each.`);
  return text;
};

// The person can only take in so much: an agent with a pile already waiting on
// them files no more until they've answered some (Paid Ads, blocked at
// Apocalyptic, had filed ten - a Bing account, a "please check" - each run another).
// Refused, not failed: the tool works.
// The ones filed in the run that's asking are one batch, not a pile: an agent that
// fills in all twelve sign-ups and then hands the person the twelve checks at once is
// doing what it should (asking in bulk), so those count only against a far higher
// ceiling, there to stop a runaway.
export const MAX_WAITING_ON_PERSON = 5;
export const MAX_ONE_BATCH = 30;
export function tooManyWaiting(agentId: string, runId?: string | null): string | null {
  const waiting = all<{ id: number; run_id: string | null }>("SELECT id, run_id FROM requests WHERE agent_id = ? AND status = 'open' AND stage IN ('person', 'waiting_you') ORDER BY id", agentId);
  const older = waiting.filter(r => !runId || r.run_id !== runId);
  if (older.length < MAX_WAITING_ON_PERSON && waiting.length < MAX_ONE_BATCH) return null;
  return `Not filed: ${waiting.length} of your requests are already waiting on the person (${waiting.map(r => `#${r.id}`).join(', ')}), and they haven't got to them yet. Don't add more for now: put this in your end-of-run summary, and ask it once one of those is answered. Carry on with what you have.`;
}

// The title of a request to rewrite an agent's instructions (the Engineer's
// engineer.rewrite_instructions answers it).
export const INSTRUCTIONS_CHANGE = 'Rewrite my instructions the way my person asked in my chat';

// When spacing approved actions out is worth it (approvals.schedule_mine, approvals.pace_mine).
const SPACING =
  "When spacing is worth it: cold or bulk email from one mailbox (providers block a mailbox that sends dozens in a minute - Zoho did at about one a second - so a few minutes apart is safer for a batch of pitches), a service that states a rate limit, or the same post or message to many places. Not worth it for different accounts (each goes at once), a handful of actions, or anything a person is waiting on now. The default is now; delay only with a reason you can give.";

const BUILTIN: ToolDef[] = [
  {
    id: 'memory.remember',
    tier: 'T0',
    description:
      "Save a note to your own memory for future runs: facts about the work, what you did (so it isn't redone), people's preferences, lessons. Not whether a tool works - that is tracked for you.",
    schema: obj({ note: str('The note, one fact or lesson') }, ['note']),
    impl: (a, ctx) => remember(ctx.agent.id, String(a.note ?? ''), Object.keys(ctx.agent.tiers)).message,
  },
  {
    id: 'files.write_file',
    tier: 'T0',
    description: 'Write a file in your own workspace (creates or replaces it). For work you build up: drafts, lists, research, prepared material.',
    schema: obj({ path: str('Relative path, e.g. "ideas/wallpapers.md"'), content: str('The full file content') }, ['path', 'content']),
    impl: async (a, ctx) => {
      const full = inWorkspace(ctx.agent.id, a.path);
      const content = String(a.content ?? '');
      if (content.length > MAX_FILE) throw new Error(`Too large (${content.length} characters); keep files under ${MAX_FILE}.`);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
      return `Saved ${String(a.path)}.`;
    },
  },
  {
    id: 'files.read_file',
    tier: 'T0',
    description: 'Read a file from your own workspace.',
    schema: obj({ path: str('Relative path') }, ['path']),
    impl: async (a, ctx) => {
      const text = await readFile(inWorkspace(ctx.agent.id, a.path), 'utf8').catch(() => {
        throw new Error(`No file at ${String(a.path)}.`);
      });
      return text.length > 60_000 ? `${text.slice(0, 60_000)}\n[cut off at 60,000 characters]` : text;
    },
  },
  {
    id: 'files.list_files',
    tier: 'T0',
    description: 'List the files in your own workspace.',
    schema: obj({}),
    impl: async (_a, ctx) => {
      const root = join(WORKSPACES, ctx.agent.id);
      const out: string[] = [];
      const walk = async (dir: string) => {
        for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
          const full = join(dir, e.name);
          if (e.isDirectory()) await walk(full);
          else out.push(`${relative(root, full).split(sep).join('/')} (${(await stat(full)).size} bytes)`);
        }
      };
      await walk(root);
      return out.length ? out.join('\n') : 'Your workspace is empty.';
    },
  },
  {
    id: 'requests.request_resource',
    tier: 'T1',
    description:
      'Ask for something you need and cannot get yourself: a tool, access, data, a decision, spend. Not an account you can sign up for in your own browser - do that yourself. Never an approval or sign-off: queue the action itself and its approval card is the sign-off. It is answered later; carry on without it for now.',
    schema: obj(
      {
        what: str("Its title: what you need, in 10 words or fewer, with what it's for, so it makes sense on its own - \"Sign in to Facebook so I can read the two groups\", not \"A request\". The details go in why."),
        why: str('Why: what it lets you do, in a sentence or two. The person reads it.'),
        evidence: str("What you tried, or what shows you need it, in a few short lines: what's blocked and by what, with counts (\"14 sites need a Google sign-in, 8 a CAPTCHA\") and two or three examples - never every item. The full list is in your sheet or files: say exactly where (the sheet, tab, and how the rows are marked). Keep every fact the person needs: which browser, which account, what you'll do without an answer. The Agency Engineer turns this into the person's steps."),
        expected_effect: str('What changes once you have it'),
      },
      ['what', 'why'],
    ),
    impl: (a, ctx) => {
      // A paragraph as the title (53 words, six lines bold on the Requests page): sent back.
      const words = String(a.what ?? '').trim().split(/\s+/).length;
      if (words > 14) return `Not filed: the title (what) is ${words} words. Make it 10 words or fewer - what you need and what for - and put the rest in why.`;
      if (APPROVAL_ASK.test(String(a.what ?? ''))) return NOT_AN_APPROVAL;
      const id = fileRequest(
        ctx.agent.id,
        ctx.runId,
        { what: String(a.what ?? ''), why: String(a.why ?? ''), evidence: a.evidence ? String(a.evidence) : null, expected_effect: a.expected_effect ? String(a.expected_effect) : null },
        ctx.now(),
        ctx.wake,
      );
      return `Filed request #${id}. You'll be told the answer at the start of a later run. Carry on without it for now.`;
    },
  },
  {
    id: 'requests.change_my_instructions',
    tier: 'T1',
    description:
      'A person told you to change how you work from now on ("never lead with the free offer", "check PostHog before sending"). The Agency Engineer rewrites your instructions to match, with nothing left that says otherwise. Their words, as they said them.',
    schema: obj({ change: str('What the person asked for, in their words'), context: str('Anything else from the conversation that explains it') }, ['change']),
    impl: async (a, ctx) => {
      const change = String(a.change ?? '').trim();
      if (!change) throw new Error('change is what the person asked for, in their words.');
      // A built-in's instructions are the app's, rewritten on every start: nobody can rewrite them.
      if ((await readMeta(ctx.agent.id))?.builtIn)
        throw new Error("Your instructions are built in and can't be rewritten. Work the way they asked from now on, keep it with memory.remember, and tell them so in your reply.");
      const id = fileRequest(
        ctx.agent.id,
        ctx.runId,
        { what: INSTRUCTIONS_CHANGE, why: `Asked in my chat: "${change}"`, evidence: a.context ? String(a.context) : null },
        ctx.now(),
        ctx.wake,
        true,
      );
      return `Filed as request #${id}: the Agency Engineer rewrites your instructions. Work the new way from now on, without waiting for it.`;
    },
  },
  {
    id: 'requests.list_my_requests',
    tier: 'T0',
    description: 'Your requests that are still open.',
    schema: obj({}),
    impl: (_a, ctx) => {
      const rows = all<{ id: number; what: string; created_at: number }>(
        "SELECT id, what, created_at FROM requests WHERE agent_id = ? AND status = 'open' ORDER BY id",
        ctx.agent.id,
      );
      return rows.length ? rows.map(r => `#${r.id}: ${r.what}`).join('\n') : 'No open requests.';
    },
  },
  {
    id: 'tasks.list_my_tasks',
    tier: 'T0',
    description: 'The tasks you owe: work other agents or people handed to you.',
    schema: obj({}),
    impl: (_a, ctx) => {
      const rows = all<{ id: number; task: string; from_agent: string | null; due_at: number | null }>(
        "SELECT id, task, from_agent, due_at FROM tasks WHERE agent_id = ? AND status = 'open' ORDER BY due_at IS NULL, due_at, id",
        ctx.agent.id,
      );
      return rows.length ? rows.map(r => `#${r.id} (from ${r.from_agent ?? 'a person'}${r.due_at ? `, due ${dueText(r.due_at)}${r.due_at < Date.now() ? ' - overdue' : ''}` : ''}): ${r.task}`).join('\n') : 'No open tasks.';
    },
  },
  {
    id: 'tasks.complete_task',
    tier: 'T1',
    description: 'Close a task you owe, with its result. Whoever handed it over is told.',
    schema: obj({ task_id: { type: 'number', description: 'The task number' }, result: str('What you did, and the result') }, ['task_id', 'result']),
    impl: async (a, ctx) => {
      const r = run(
        "UPDATE tasks SET status = 'done', result = ?, done_at = ? WHERE id = ? AND agent_id = ? AND status = 'open'",
        wholeTask(String(a.result ?? ''), 'result'),
        ctx.now(),
        Number(a.task_id),
        ctx.agent.id,
      );
      if (!r.changes) throw new Error(`You have no open task #${String(a.task_id)}.`);
      // Whoever handed it over hears the result now, not on its next scheduled run.
      const from = one<{ from_agent: string | null }>('SELECT from_agent FROM tasks WHERE id = ?', Number(a.task_id))?.from_agent;
      if (from && from !== ctx.agent.id) {
        ctx.wake(from, 'task done', `Task #${String(a.task_id)} from ${ctx.agent.name} is done.`);
        await handoffLines(ctx.agent.id, from, 'done', String(a.result ?? ''), ctx.now());
      }
      return `Task #${String(a.task_id)} closed.`;
    },
  },
  {
    id: 'tasks.delegate_task',
    tier: 'T1',
    description: "Hand work to another agent in the agency whose job it is. It's woken to do it, and you're told the result on a later run.",
    schema: obj({ agent_id: str('The agent to hand it to (its id)'), task: str('What to do, with everything it needs to know'), due: str('Optional: when it is needed by - a date or time (2026-12-01, 2026-12-01T17:00) or "in 6 hours". Only a real deadline: it runs that agent sooner until the task is done.') }, ['agent_id', 'task']),
    impl: async (a, ctx) => {
      const target = String(a.agent_id ?? '');
      const fleet = await ctx.fleet();
      if (target === ctx.agent.id) throw new Error("That's you. Do it yourself.");
      const who = fleet.find(f => f.id === target);
      if (!who) throw new Error(`No agent "${target}". The agents are: ${fleet.map(f => `${f.id} (${f.name})`).join(', ') || 'none'}.`);
      // One that's stopped or on standby wouldn't start on it: the work would just sit.
      const state = one<{ state: string }>('SELECT state FROM agent_state WHERE agent_id = ?', target)?.state;
      if (state === 'stopped' || state === 'draining')
        throw new Error(
          `${who.name} is ${state === 'stopped' ? 'stopped' : 'on standby'} - a person's choice - so it won't pick work up now. Do what you can another way, or leave it for when it's back on (note it with memory.remember); don't file a request about it.`,
        );
      const task = wholeTask(String(a.task ?? ''), 'task');
      const due = parseDue(a.due, ctx.now());
      const r = run('INSERT INTO tasks (agent_id, from_agent, task, created_at, due_at) VALUES (?, ?, ?, ?, ?)', target, ctx.agent.id, task, ctx.now(), due);
      ctx.wake(target, 'handoff', `Task #${r.lastInsertRowid} from ${ctx.agent.name}: ${task}`);
      await handoffLines(ctx.agent.id, target, 'asked', task, ctx.now());
      return `Handed to ${who.name} as task #${r.lastInsertRowid}${due ? `, due ${dueText(due)}` : ''}.`;
    },
  },
  {
    id: 'approvals.withdraw_mine',
    tier: 'T1',
    description:
      "Take some of YOUR OWN actions that are still waiting for a person's approval off their Approvals page, so you can queue fixed versions - e.g. a person rejected one of ten emails asking for a change that applies to all ten. Only when you're confident they should go: the person told you to (in a rejection note or their message to you), or they rejected one of yours and these plainly have exactly the same problem. Never to tidy up or on a hunch - if the person might want to see them as they are, leave them. Withdrawn ones don't happen; queue the fixed versions after, and say in your summary what you withdrew and why.",
    schema: obj(
      {
        approval_ids: { type: 'array', items: { type: 'string' }, description: 'The ids (apv_...) of your waiting actions to withdraw - from "Your actions waiting for a person\'s approval".' },
        why: str('In a sentence, why these go - e.g. what the person said, or the problem they rejected'),
      },
      ['approval_ids', 'why'],
    ),
    impl: (a, ctx) => withdrawMine(ctx.agent.id, a, ctx.now()),
  },
  // When its approved actions run (action-queue.ts): its call, never a pace the system forces.
  {
    id: 'approvals.queue_mine',
    tier: 'T0',
    description:
      'Your approved actions that have not run yet (scheduled, or PAUSED after one failed) with when each runs, how many of your approved actions ran lately on each account (last hour / 24 hours), recent failures with their errors, and any pace or hold you have. Read it before deciding when the rest go.',
    schema: obj({}),
    impl: (_a, ctx) => queueMine(ctx.agent.id, ctx.now()),
  },
  {
    id: 'approvals.schedule_mine',
    tier: 'T0',
    description:
      `Decide when your approved actions that have not run yet go: run "now", "later" (after delay_minutes), "spread" (over over_minutes, each account's on its own, starting after delay_minutes), or "cancel". Pick them by approval_ids, or by tool and/or account (default: all of yours waiting). Paused ones (after a failure) wait for this. ${SPACING} After a failure that looks like a sending or rate limit (a 500 or "blocked" right after a burst that was working), spread the rest out or set them for later rather than cancelling; cancel only what should no longer happen.`,
    schema: obj(
      {
        run: { type: 'string', enum: ['now', 'later', 'spread', 'cancel'], description: 'When they go' },
        approval_ids: { type: 'array', items: { type: 'string' }, description: 'Optional: which ones (apv_...); default all matching tool/account' },
        tool: str('Optional: only this tool (its id)'),
        account: str('Optional: only this account (the mailbox or account they are sent as)'),
        delay_minutes: { type: 'number', description: 'later/spread: minutes from now before the first, up to 10080' },
        over_minutes: { type: 'number', description: 'spread: the time to spread them over, per account' },
        why: str('In a sentence, why - shown to the person on each action'),
      },
      ['run', 'why'],
    ),
    impl: (a, ctx) => scheduleMine(ctx.agent.id, a, ctx.now()),
  },
  {
    id: 'approvals.pace_mine',
    tier: 'T0',
    description: `Before a batch is approved: space out a tool's approved actions on one account (or on each account of it) - ones approved while the pace lasts run at least every_minutes apart, so a person approving them all at once never sends them in one burst. every_minutes 0 removes it. Use it when you queue a batch that needs it (e.g. 40 cold pitches from one mailbox), not by habit. ${SPACING}`,
    schema: obj(
      {
        tool: str('The tool (its id, e.g. zoho-mail.zohomail_send_mail)'),
        account: str('Optional: the account (the mailbox they are sent from); default each account of the tool, separately'),
        every_minutes: { type: 'number', description: 'At least this far apart (0 removes the pace), up to 1440' },
        for_hours: { type: 'number', description: 'How long the pace lasts, default 24, up to 168' },
        why: str('In a sentence, why - shown to the person on each action it delays'),
      },
      ['tool', 'every_minutes'],
    ),
    impl: (a, ctx) => paceMine(ctx.agent.id, a, ctx.now()),
  },
  {
    id: 'ops.book_next_run',
    tier: 'T0',
    description: 'Book your own next run, naming the work it is for. delay_minutes: how long from now (0 = as soon as this one ends), up to 10080 (7 days) - work for Monday is booked for Monday.',
    schema: obj({ reason: str('The work the run is for'), delay_minutes: { type: 'number', description: '0 to 10080' } }, ['reason']),
    impl: (a, ctx) => {
      if (ctx.level === APOCALYPTIC) return "Not needed: at your pace your next run starts as soon as this one ends.";
      // Up to a week: capped at a day, "Monday's report" ran on Saturday and found nothing to do.
      const delay = Math.max(0, Math.min(10_080, Number(a.delay_minutes) || 0));
      // Merged only into its own booking still in the future - not a wake-up that's
      // due now (a request answered), which would pull a Monday run forward to now.
      const pending = one<{ id: number }>("SELECT id FROM bookings WHERE agent_id = ? AND trigger = 'self-booked' AND due_at > ?", ctx.agent.id, ctx.now());
      const due = ctx.now() + delay * 60_000;
      if (pending) run('UPDATE bookings SET due_at = MIN(due_at, ?), task = ? WHERE id = ?', due, String(a.reason ?? ''), pending.id);
      else
        run(
          "INSERT INTO bookings (agent_id, trigger, task, due_at, created_at) VALUES (?, 'self-booked', ?, ?, ?)",
          ctx.agent.id,
          String(a.reason ?? '').slice(0, 1000),
          due,
          ctx.now(),
        );
      return delay ? `Booked: your next run starts in about ${delay} minutes.` : 'Booked: your next run starts once this one ends.';
    },
  },
  {
    id: 'ops.start_parallel_run',
    tier: 'T0',
    description:
      "Start a run of yourself on one independent piece of your work (one business's film, one account, one batch), working at the same time as you. It has your tools, files and memory, and its cost and output are yours. Name the piece exactly, with everything it needs (which folder or record is its own). Call it once per piece.",
    schema: obj({ piece: str('The one piece of work it does, in full: what, which business/folder/record, and what done looks like') }, ['piece']),
    impl: (a, ctx) => {
      const slots = parallelSlots(ctx.level);
      // Behind on a goal: the agency starts its parallel runs itself (goals.ts).
      const managed = paceFor(ctx.agent, ctx.now())?.parallel ?? 1;
      if (managed > 1 && !ctx.parallel) return `The agency is already running ${managed} of you at once to reach your goal, and starts each one itself. Take your own slice of the work.`;
      if (ctx.parallel) return 'You are a parallel run yourself: do your own piece. Only your main run starts parallel runs.';
      const piece = String(a.piece ?? '').trim().slice(0, 4000);
      if (!piece) return 'Name the piece of work it is for.';
      const going = one<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE agent_id = ? AND trigger = 'parallel' AND status = 'running'", ctx.agent.id)?.n ?? 0;
      const queued = one<{ n: number }>("SELECT COUNT(*) AS n FROM bookings WHERE agent_id = ? AND trigger = 'parallel'", ctx.agent.id)?.n ?? 0;
      run("INSERT INTO bookings (agent_id, trigger, task, due_at, created_at) VALUES (?, 'parallel', ?, ?, ?)", ctx.agent.id, piece, ctx.now(), ctx.now());
      return going + queued >= slots
        ? `Queued: ${slots} parallel runs are already going or starting, so this one starts as soon as one of them ends.`
        : 'Started: a parallel run of you begins on it within a few seconds.';
    },
  },
  ...SELF_SETTINGS,
];

export const BUILTIN_IDS = new Set(BUILTIN.map(t => t.id));

// Integration tools (web, email, GitHub...): each area registers its tools
// here as it's built. An agent gets the ones it holds in TOOLS.yaml, at the
// tier its builder gave them; the built-ins every agent gets, at their own tier.
const REGISTERED = new Map<string, ToolDef>();
export function registerTools(defs: ToolDef[]) {
  for (const d of defs) REGISTERED.set(d.id, d);
}
// Ones that no longer exist (their integration was discarded), unless something else registered it since.
export function unregisterTools(defs: ToolDef[]) {
  for (const d of defs) if (REGISTERED.get(d.id) === d) REGISTERED.delete(d.id);
}
export type { ToolDef };
// Every tool that exists: the plumbing every agent gets, and every registered one
// (an integration's, connected or not; the web tools; the Agency Engineer's).
export const registeredToolIds = () => new Set([...BUILTIN_IDS, ...REGISTERED.keys()]);
// Something here serves it: registered, built in, or a family (web.browse) whose members are.
export const servedHere = (id: string) => BUILTIN_IDS.has(id) || REGISTERED.has(id) || id in FAMILIES;

// One catalogue tool that stands for a set: holding web.browse means browsing
// (open, click, type...) in the browser, at web.browse's tier unless the agent
// holds a member itself (every agent holds the browser kit: catalog.ts).
const FAMILIES: Record<string, string[]> = {
  'web.browse': [
    'signed_in_browser.open', 'signed_in_browser.click', 'signed_in_browser.type', 'signed_in_browser.scroll', 'signed_in_browser.back',
    'signed_in_browser.forward', 'signed_in_browser.reload', 'signed_in_browser.look', 'signed_in_browser.find', 'signed_in_browser.page_text',
    'signed_in_browser.screenshot', 'signed_in_browser.zoom', 'signed_in_browser.wait', 'signed_in_browser.press', 'signed_in_browser.hover', 'signed_in_browser.tabs',
  ],
};

// Every tool an agent holds, with its tier: TOOLS.yaml plus family members.
export function heldTools(agent: AgentDef): Record<string, Tier> {
  const held: Record<string, Tier> = { ...agent.tiers };
  for (const [family, members] of Object.entries(FAMILIES))
    if (family in agent.tiers) for (const m of members) held[m] ??= agent.tiers[family];
  return held;
}

// Run-end hooks: tools that hold something open during a run (a browser)
// let it go here.
const runEndHooks: ((runId: string) => Promise<void> | void)[] = [];
export const onRunEnd = (fn: (runId: string) => Promise<void> | void) => void runEndHooks.push(fn);
export async function runEnded(runId: string) {
  for (const fn of runEndHooks) await Promise.resolve(fn(runId)).catch(() => {});
}
// A queued action decided (approved and run, rejected, or expired): what was kept
// for it can go (browser.ts keeps the page a click waits on).
const approvalHooks: ((runId: string) => Promise<void> | void)[] = [];
export const onApprovalSettled = (fn: (runId: string) => Promise<void> | void) => void approvalHooks.push(fn);
export async function approvalSettled(runId: string | null) {
  if (!runId) return;
  for (const fn of approvalHooks) await Promise.resolve(fn(runId)).catch(() => {});
}
const find = (id: string) => BUILTIN.find(t => t.id === id) ?? REGISTERED.get(id);

// Runs a tool a person approved, with the exact arguments the agent queued.
// An agent taking its own waiting approvals back (approvals.withdraw_mine), so a
// person who rejected one of a batch for something that applies to all of them
// isn't left rejecting the rest one by one. When to is the agent's judgement (its
// tool description); here only that they're its own and still waiting.
export function withdrawMine(agentId: string, a: Record<string, unknown>, now: number): string {
  const ids = [...new Set((Array.isArray(a.approval_ids) ? a.approval_ids : []).map(String))];
  if (!ids.length) throw new Error('Give the ids of the waiting actions to withdraw.');
  const why = String(a.why ?? '').trim().slice(0, 500);
  const done: string[] = [];
  const skipped: string[] = [];
  for (const id of ids) {
    const p = one<{ run_id: string }>("SELECT run_id FROM approvals WHERE id = ? AND agent_id = ? AND status = 'pending'", id, agentId);
    if (!p || !run("UPDATE approvals SET status = 'withdrawn', decided_at = ?, note = ? WHERE id = ? AND status = 'pending'", now, why || 'Withdrawn by its agent.', id).changes) {
      skipped.push(id);
      continue;
    }
    run("UPDATE actions SET outcome = 'refused' WHERE approval_id = ? AND outcome = 'queued'", id);
    void approvalSettled(p.run_id);
    done.push(id);
  }
  if (!done.length) throw new Error(`Nothing withdrawn: none of those is one of yours still waiting (${skipped.join(', ')}).`);
  return `Withdrew ${done.length} (${done.join(', ')}) - they won't happen and are off the person's Approvals page.${skipped.length ? ` Not yours or no longer waiting: ${skipped.join(', ')}.` : ''} Now queue the fixed versions, and say in your summary what you withdrew and why.`;
}

export async function runApproved(ctx: RunCtx, id: string, args: Record<string, unknown>): Promise<string> {
  await integrationsLoaded();
  const impl = find(id);
  if (!impl) throw new Error(`${id} no longer exists.`);
  if (impl.ready && !impl.ready()) throw new Error(`${id} isn't connected right now.`);
  try {
    const out = await impl.impl(args, ctx);
    healthOk(ctx.agent.id, id, ctx.now());
    return out;
  } catch (e) {
    const message = (e as Error).message || 'It failed.';
    const pause = rateLimitPause(message);
    if (pause) {
      pausedUntil.set(limitOf(id), { until: ctx.now() + pause, why: message });
      throw new Error(`${message} (${limitOf(id)}'s limit is reached - not a broken tool. Queue it again after about ${clock(ctx.now() + pause)}.)`);
    }
    healthFail(ctx.agent.id, id, ctx.now(), message);
    // Approved writes fail too: Lead Researcher re-worded one note six times for a
    // plugin that sent it as the query string, and nothing told the engineer.
    if (failuresLastHour(id, ctx.now()) + 1 >= FAILS_PER_RUN && reportFailing(ctx, id, message))
      throw new Error(`${message} (${id} keeps failing, for any input: it's with the Agency Engineer to fix. Don't queue it again until it's fixed - you'll see it working in your tools list.)`);
    throw e;
  }
}

// Names a provider accepts: [a-zA-Z0-9_-], up to 64.
export const toolName = (id: string) => id.replace(/\./g, '__').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

const WHY = 'For the person approving: one or two plain sentences on why this, with what it rests on (a source, a finding). Shown on their card; not sent to the service.';

// The email of the person an agent works for: its owner, or with none the agency's
// own person (the host, or its only person). Null: nobody known.
// "Email me" is the agent's owner's inbox (decided 2026-11-02): in an organization,
// Jo's agent emails Jo, not Sam who hosts it; in your own agency that's you. Never
// the mailbox's owner. An owner with no email on file gets null, not someone else's.
export async function ownerEmail(agentId: string): Promise<string | null> {
  const meta = await readMeta(agentId);
  let name = realName(meta?.owner) ?? getSetting<string | null>('host_person', null);
  if (!name) {
    const people = (await readdir(join(DATA_DIR, 'people')).catch(() => [] as string[])).filter(f => f.endsWith('.json'));
    if (people.length === 1) name = people[0].replace(/\.json$/, '');
  }
  if (!name) return null;
  const email = (await loadPerson(name)).email?.trim();
  return email && /@/.test(email) ? email : null;
}

// The tools this run can call, and the ones it holds that aren't working yet.
export function toolsFor(agent: AgentDef): { specs: ToolSpec[]; ids: Map<string, string>; notReady: string[] } {
  const ids = new Map<string, string>(); // provider name -> tool id
  const specs: ToolSpec[] = [];
  const add = (t: ToolDef) => {
    ids.set(toolName(t.id), t.id);
    specs.push({ name: toolName(t.id), description: t.description, schema: t.schema });
  };
  BUILTIN.forEach(add);
  const held = heldTools(agent);
  for (const id of Object.keys(held)) {
    const t = REGISTERED.get(id);
    if (!t || BUILTIN_IDS.has(id) || !(t.ready?.() ?? true)) continue;
    // One that waits for a person says why, for the card: a new Zoho Lead's card
    // was only its fields. Taken off before the tool runs.
    if (tierOf(agent, id) === 'T2' && !/^(engineer|doctor)\./.test(id)) {
      const s = t.schema as { properties?: Record<string, unknown>; required?: string[] };
      add({ ...t, schema: { ...s, properties: { ...(s.properties ?? {}), why: { type: 'string', description: WHY } }, required: [...(s.required ?? []), 'why'] } });
    } else add(t);
  }
  const notReady = Object.keys(agent.tiers).filter(id => !LEGACY.has(id) && !FAMILIES[id] && !ids.has(toolName(id)));
  return { specs, ids, notReady };
}

// Baseline tools from before the runner, which the built-ins replace.
const LEGACY = new Set(['memory.propose_memory', 'ops.propose_own_followup_run', 'channel.post_to_own_channel']);

export const tierOf = (agent: AgentDef, id: string): Tier =>
  BUILTIN.find(t => t.id === id)?.tier ?? heldTools(agent)[id] ?? REGISTERED.get(id)?.tier ?? 'T2';

// --- One call --------------------------------------------------------------------

export type CallOutcome = {
  id: string; // tool id (server.tool), or the name the model used if unknown
  content: string;
  error: boolean;
  outcome: 'ok' | 'failed' | 'queued' | 'refused';
  counted: number; // output actions it counts for
  approvalId?: string;
  images?: ToolImage[]; // a picture it gave back (ToolDef.media)
};

// How many output acts one call is: a batch counts once per item - a list of
// records or rows, not of words (an issue with 6 labels was counted as 6 issues).
const isBatch = (v: unknown): v is unknown[] => Array.isArray(v) && v.length > 0 && v.every(x => x !== null && typeof x === 'object');
// An MCP server's own call often wraps the records: body is { data: [ ... ] },
// or that JSON in a string (path_variables beside it). One level, and only the
// list the service treats as the records - not every array inside one record.
function batchInBody(v: unknown): number | null {
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t.startsWith('{') && !t.startsWith('[')) return null;
    try {
      v = JSON.parse(t) as unknown;
    } catch {
      return null;
    }
  }
  if (isBatch(v)) return Math.min(v.length, 50);
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const key of ['data', 'records', 'inputs']) {
      const inner = (v as Record<string, unknown>)[key];
      if (isBatch(inner)) return Math.min(inner.length, 50);
    }
  }
  return null;
}
export function actsIn(args: Record<string, unknown>): number {
  for (const v of Object.values(args)) if (isBatch(v)) return Math.min(v.length, 50);
  if ('body' in args) {
    const n = batchInBody(args.body);
    if (n != null) return n;
  }
  return 1;
}

// A hand-off shows in both agents' chats, so a person can see what one asked
// another and what came back: in the giver's and the doer's, everyone's to read.
async function handoffLines(fromId: string, toId: string, step: 'asked' | 'done', text: string, at: number) {
  const name = async (id: string) => (await readMeta(id))?.name ?? id;
  const [from, to] = [await name(fromId), await name(toId)];
  const line = (agentId: string, other: string, side: 'from' | 'to') =>
    run("INSERT INTO dm (agent_id, kind, body, at, person_id) VALUES (?, 'handoff', ?, ?, NULL)", agentId, JSON.stringify({ kind: 'handoff', step, side, other, text: text.slice(0, 600) }), at);
  // fromId sent it (the task, or its result), toId got it.
  line(fromId, to, 'to');
  line(toId, from, 'from');
}

// Past a natural limit? Counts what it already did (or queued) in the window.
export function limitHit(agent: AgentDef, id: string, now: number): string | null {
  const limit = agent.limits.find(l => l.tool === id);
  if (!limit) return null;
  const since = now - limit.per_hours * 3_600_000;
  // One a person turned down (or let expire) didn't happen, so it doesn't use the limit up:
  // Event Scout's save to the wrong folder was rejected, and its corrected one refused for the week.
  const done = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM actions a WHERE a.agent_id = ? AND a.tool = ? AND a.at >= ? AND (a.outcome = 'ok' OR (a.outcome = 'queued'
       AND NOT EXISTS (SELECT 1 FROM approvals p WHERE p.id = a.approval_id AND p.status IN ('rejected', 'expired', 'withdrawn'))))`,
    agent.id,
    id,
    since,
  )?.n ?? 0;
  if (done < limit.max) return null;
  const window = limit.per_hours === 24 ? 'a day' : limit.per_hours % 24 === 0 ? `${limit.per_hours / 24} days` : `${limit.per_hours} hours`;
  return `Not done: ${id} is limited to ${limit.max} per ${window} for this job${limit.why ? ` (${limit.why})` : ''}, and that's been reached. This doesn't count toward your output. If a person asked you for this, tell them this limit stopped it and that the Agency Engineer can raise or remove it if they ask it to. Otherwise put your effort into the rest of your work: ${agent.ferocity.extra_effort}`;
}

let approvalSeq = 0;
// Workspace files counted toward a run's target, per run: past the first few
// they don't count - writing notes isn't the agent's output, and an agent whose
// real work is blocked would otherwise pad its target with them.
const WORKSPACE_COUNTED = 5;
const workspaceCounted = new Map<string, number>();
// A tool that has failed 3 times in a run isn't called again in it: an agent
// was calling a broken one ten times a second. The failures are on record (tool
// health), where the Agency Doctor sees them.
const FAILS_PER_RUN = 3;
// No cap on how often an agent calls a tool in a run (Max, 18 Nov 2026: "NEVER
// EVER ... caps ... unless for like legal or banning reasons"). The old cap of 10
// calls of any uncounted tool stopped real work: a launch film needs dozens of
// frame pulls, scans and asset fetches. The one left is reports to the owner's
// own inbox (a couple a run): an agent sent Max five in one run.
const REPORTS_PER_RUN = 2;
const repeatsInRun = new Map<string, number>();
const failedInRun = new Map<string, { n: number; last: string }>();
// A service that says its limit is reached (429, "rate limit"): its tools pause for
// every agent until it should have reset - an hour for a daily limit, a minute
// otherwise - rather than each agent spending calls to find out, and it isn't a
// broken tool (Zoho's 24-hour limit read as one).
const pausedUntil = new Map<string, { until: number; why: string }>();
// Google says a quota as a 403 ("exceeded your quota", quotaExceeded, dailyLimitExceeded,
// RESOURCE_EXHAUSTED): one project's daily quota - YouTube's is shared by every person
// on our Google client - read as a broken tool had every agent hammer it and file requests.
export function rateLimitPause(message: string): number | null {
  const daily = /exceeded your\b[^.]{0,80}quota|quota exceeded|quotaExceeded|dailyLimitExceeded/i.test(message);
  if (!daily && !/\b429\b|rate limit|too many requests|many requests fired|rateLimitExceeded|RESOURCE_EXHAUSTED/i.test(message)) return null;
  return daily || /24 hours|daily|per day|a day|today/i.test(message) ? 3_600_000 : 60_000;
}
// Web search with its allowance used up (Tavily's free mode is one hourly allowance
// shared by everyone): the same search in the agent's own browser, as a person would -
// no key, nothing for anyone to do. DuckDuckGo's plain results page reads cleanly.
async function searchInBrowser(args: Record<string, unknown>, ctx: RunCtx): Promise<string | null> {
  const q = String(args.query ?? '').trim();
  // Only for an agent that holds the browser, and as its own browser step (its checks,
  // limits and record), never around them.
  if (!q || !ctx.agent.tiers?.['signed_in_browser.open']) return null;
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  const r = await execute(ctx, { id: `search-${ctx.now()}`, name: 'signed_in_browser__open', args: { url } }, new Map([['signed_in_browser__open', 'signed_in_browser.open']]));
  if (r.error) {
    console.error('[tools] Searching in the browser instead failed:', r.content.slice(0, 300));
    return null;
  }
  return `(Web search's allowance is used up for now, so this search ran in your browser: ${url}. Open a result with signed_in_browser.open or web.fetch_page.)\n\n${r.content}`;
}
const serviceOf = (id: string) => id.split('.')[0];
// What a limit pauses: a service's tools together - but the web tools each on its
// own, since each is served by something else (search hitting Tavily's free cap
// paused reading pages, which never touches Tavily).
const limitOf = (id: string) => (serviceOf(id) === 'web' ? id : serviceOf(id));
const clock = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
// A connection's tool that keeps failing (3 times in an hour, any agents, and not
// working for anyone in between) goes straight to the Agency Engineer to
// diagnose and fix - once per tool while that's open - instead of waiting for
// an agent to report it or the Agency Doctor's next look. Not the plumbing, and
// not the web tools (a site answering 404 isn't a broken tool).
// Whether it's with the engineer now (filed, or already open).
function reportFailing(ctx: RunCtx, id: string, message: string): boolean {
  if (ctx.agent.id === FLEET_ENGINEER || /^(files|tasks|requests|memory|ops|web|browser|engineer|doctor)\./.test(id)) return false;
  const what = `Fix the tool ${id}: it keeps failing`;
  if (one("SELECT 1 FROM requests WHERE what = ? AND status = 'open'", what)) return true;
  // Its connection is failing and already with the Engineer: that one job, not a
  // request per tool on top of it.
  if (repairingConnectionOf(id)) return true;
  fileRequest(ctx.agent.id, ctx.runId, { what, why: `${id} has failed ${FAILS_PER_RUN} or more times in the last hour (most recently for ${ctx.agent.name}).`, evidence: `Last error: ${message.slice(0, 1500)}` }, ctx.now(), ctx.wake, true);
  return true;
}
// Its failures in the last hour, from any agent (called directly, or approved and
// run), since it last worked for anyone: a tool that works for other inputs isn't
// broken - a wrong path's 404 had the engineer spend 14 runs saying so.
const failuresLastHour = (id: string, now: number) => {
  const since = Math.max(now - 3_600_000, one<{ t: number | null }>('SELECT MAX(last_ok) AS t FROM tool_health WHERE tool = ?', id)?.t ?? 0);
  return (
    // One that waited on approval is counted once, by its approval, below.
    (one<{ n: number }>("SELECT COUNT(*) AS n FROM actions WHERE tool = ? AND outcome = 'failed' AND approval_id IS NULL AND at > ?", id, since)?.n ?? 0) +
    (one<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE tool = ? AND result LIKE 'Approved, but it failed%' AND decided_at > ?", id, since)?.n ?? 0)
  );
};

export async function execute(ctx: RunCtx, call: Call, ids: Map<string, string>): Promise<CallOutcome> {
  const id = ids.get(call.name) ?? call.name.replace('__', '.');
  // Counted: what its plan counts, and every action under a KPI label (its goals: goals.ts).
  const counts = ctx.agent.ferocity.counts.includes(id) || ctx.agent.output.some(o => o.action === id);
  const tier = tierOf(ctx.agent, id);
  const record = (o: Omit<CallOutcome, 'id'>) => {
    run(
      'INSERT INTO actions (run_id, agent_id, tool, fields, tier, outcome, output, approval_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ctx.runId,
      ctx.agent.id,
      id,
      JSON.stringify(Object.keys(call.args)),
      tier,
      o.outcome,
      o.counted,
      o.approvalId ?? null,
      ctx.now(),
    );
    return { id, ...o };
  };

  const impl = find(id);
  // Only tools this run was given: built-ins, and registered tools it holds.
  if (!impl || (!BUILTIN_IDS.has(id) && !(id in heldTools(ctx.agent)))) return record({ content: `There is no tool "${call.name}" you can use.`, error: true, outcome: 'refused', counted: 0 });
  if (impl.ready && !impl.ready()) return record({ content: `${id} isn't connected right now.`, error: true, outcome: 'refused', counted: 0 });

  const hit = limitHit(ctx.agent, id, ctx.now()) ?? (id === 'requests.request_resource' ? tooManyWaiting(ctx.agent.id, ctx.runId) : null);
  if (hit) return record({ content: hit, error: true, outcome: 'refused', counted: 0 });

  // A required input left out or empty is refused here, before anything runs
  // or is queued: a person shouldn't be asked to approve a call that can't work.
  const missing = ((impl.schema as { required?: string[] }).required ?? []).filter(k => {
    const v = call.args[k];
    return v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (typeof v === 'number' && !Number.isFinite(v));
  });
  if (missing.length) return record({ content: `Missing ${missing.join(', ')}: give ${missing.length === 1 ? 'it' : 'them'} and call again.`, error: true, outcome: 'refused', counted: 0 });

  const { why, ...args } = call.args;
  if (!('why' in ((impl.schema as { properties?: Record<string, unknown> }).properties ?? {}))) call = { ...call, args };
  const n = counts ? actsIn(call.args) : 0;
  const granted = tier === 'T2' && !!impl.granted && (await Promise.resolve(impl.granted(call.args, ctx)).catch(() => false));
  if (tier === 'T2' && !granted) {
    // The same action on the same thing already waiting for a person: one card, not two.
    // The argument that says which record (an id, a company, an email) - not a type
    // every call shares (object_type: "Leads" let only one Lead wait at a time).
    const key = ((impl.schema as { required?: string[] }).required ?? []).find(k => /(^|_)(id|company|email|name|title|to|lead|record|issue|number)$/i.test(k) && !/type|module|kind/i.test(k));
    const waiting = () =>
      key !== undefined &&
      call.args[key] !== undefined &&
      all<{ args: string }>("SELECT args FROM approvals WHERE agent_id = ? AND tool = ? AND status = 'pending'", ctx.agent.id, id).some(
        q => JSON.stringify((JSON.parse(q.args) as Record<string, unknown>)[key]) === JSON.stringify(call.args[key]),
      );
    const already = () =>
      record({
        content:
          `${id} for that ${key!.replace(/_/g, ' ')} is already waiting for a person's approval - don't queue it again. Carry on with other work.` +
          // Two agents waiting on one connection: one card for both.
          (id === 'engineer.publish_integration' ? ' To give it to another agent too, withdraw that card (engineer.withdraw_proposal) and propose it once with the other agent in also.' : ''),
        error: true,
        outcome: 'refused',
        counted: 0,
      });
    if (waiting()) return already();
    const approvalId = `apv_${ctx.now().toString(36)}${(approvalSeq++).toString(36)}`;
    const hours = ctx.agent.approvalHours[id] ?? 24;
    let stored: Record<string, unknown> = typeof why === 'string' && why.trim() ? { ...call.args, _why: why.trim().slice(0, 600) } : call.args;
    if (impl.preview)
      try {
        stored = { ...stored, ...(await impl.preview(call.args, ctx)) };
      } catch (e) {
        return record({ content: (e as Error).message, error: true, outcome: 'refused', counted: 0 });
      }
    // Again, now: two calls in one turn both pass the check above while their
    // previews run, and a person got the same card twice.
    if (waiting()) return already();
    run(
      'INSERT INTO approvals (id, agent_id, run_id, tool, args, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      approvalId,
      ctx.agent.id,
      ctx.runId,
      id,
      JSON.stringify(stored),
      ctx.now(),
      ctx.now() + hours * 3_600_000,
    );
    return record({
      content: `'${id}' needs a person's decision before it runs. It has been QUEUED with the exact arguments you gave - don't call it again (that would queue a duplicate). Carry on with the rest of your work and list it as waiting for approval in your summary. Don't try to get the same effect another way.`,
      error: false,
      outcome: 'queued',
      counted: n,
      approvalId,
    });
  }
  const paused = pausedUntil.get(limitOf(id));
  // Web search's limit reached: the search is done in the agent's own browser instead.
  if (paused && paused.until > ctx.now() && id === 'web.web_search') {
    const found = await searchInBrowser(call.args, ctx);
    if (found) return record({ content: found, error: false, outcome: 'ok', counted: n });
  }
  if (paused && paused.until > ctx.now())
    return record({
      content: `Not called: ${limitOf(id)}'s limit was reached (${paused.why.slice(0, 200)}). Its tools are paused for every agent until about ${clock(paused.until)}. That isn't a broken tool and doesn't count against you - do the rest of your work meanwhile.`,
      error: true,
      outcome: 'refused',
      counted: 0,
    });
  const failKey = `${ctx.runId}|${id}`;
  if (id === 'gmail.send_to_me') {
    const made = (repeatsInRun.get(failKey) ?? 0) + 1;
    repeatsInRun.set(failKey, made);
    if (made > REPORTS_PER_RUN)
      return record({
        content: `That's ${REPORTS_PER_RUN} reports to your owner this run. Put the rest in your summary.`,
        error: true,
        outcome: 'refused',
        counted: 0,
      });
  }
  const failed = failedInRun.get(failKey);
  if (failed && failed.n >= FAILS_PER_RUN)
    return record({
      content: `${id} has failed ${failed.n} times this run (last: ${failed.last.slice(0, 200)}). Don't call it again this run - it's on record, and if it's broken it gets fixed. Do other work, or end the run.`,
      error: true,
      outcome: 'refused',
      counted: 0,
    });
  try {
    // A report goes to the agent's owner (ownerEmail), whatever the agent passed.
    if (id === 'gmail.send_to_me') call = { ...call, args: { ...call.args, _to: (await ownerEmail(ctx.agent.id)) ?? undefined } };
    let images: ToolImage[] | undefined;
    let content: string;
    // Raced against its budget (watchdog.ts layer 1): a hung tool hands the model an
    // error and the run goes on; counted as the tool failing, so one that keeps
    // hanging reaches the Agency Engineer.
    const budget = callTimeoutMs(id);
    const slot = callStarted(ctx.runId, id, ctx.now());
    let raced: Awaited<ReturnType<typeof withTimeout<{ text: string; images?: ToolImage[] }>>>;
    try {
      raced = await withTimeout(impl.media ? impl.media(call.args, ctx) : Promise.resolve(impl.impl(call.args, ctx)).then((text: string) => ({ text })), budget);
    } finally {
      callEnded(ctx.runId, slot, ctx.now());
    }
    if (!raced.ok) throw new Error(toolTimedOut(id, budget));
    content = raced.value.text;
    images = raced.value.images;
    healthOk(ctx.agent.id, id, ctx.now());
    let counted = n;
    // Only for an agent with real output besides files (Outreach: emails, the CRM);
    // for one whose job is writing documents, its files are the output.
    if (n && id.startsWith('files.') && ctx.agent.ferocity.counts.some(c => !c.startsWith('files.'))) {
      const used = workspaceCounted.get(ctx.runId) ?? 0;
      counted = Math.max(0, Math.min(n, WORKSPACE_COUNTED - used));
      workspaceCounted.set(ctx.runId, used + counted);
      if (counted < n) content += `\n(Saved. Workspace files past the first ${WORKSPACE_COUNTED} in a run don't count toward your target: do your real work, or if it's blocked, say so and stop.)`;
    }
    return { ...record({ content, error: false, outcome: 'ok', counted }), ...(images?.length ? { images } : {}) };
  } catch (e) {
    const message = (e as Error).message || 'It failed.';
    const pause = rateLimitPause(message);
    if (pause) {
      pausedUntil.set(limitOf(id), { until: ctx.now() + pause, why: message });
      if (id === 'web.web_search') {
        const found = await searchInBrowser(call.args, ctx);
        if (found) return record({ content: found, error: false, outcome: 'ok', counted: n });
      }
      return record({
        content: `${message}\n(${limitOf(id)}'s limit is reached: its tools are paused for every agent until about ${clock(ctx.now() + pause)}. Not a broken tool - do the rest of your work meanwhile.)`,
        error: true,
        outcome: 'refused',
        counted: 0,
      });
    }
    healthFail(ctx.agent.id, id, ctx.now(), message);
    failedInRun.set(failKey, { n: (failed?.n ?? 0) + 1, last: message });
    // Three failures of it in the last hour, from any agent (each agent may hit it once a run).
    const lastHour = failuresLastHour(id, ctx.now()) + 1;
    if (lastHour >= FAILS_PER_RUN) reportFailing(ctx, id, message);
    // Not output: a failure counted, a broken drive.append_doc carried Revenue Ops to its target.
    return record({ content: message, error: true, outcome: 'failed', counted: 0 });
  }
}

// Whether anything the agent is counted by can still work this run: a counted
// tool that has failed its limit this run is no way to reach a target.
// Workspace files past their allowance count for nothing, so they're no way either
// (Content & SEO was nudged four times after its fifth).
export const canStillCount = (agent: AgentDef, runId: string, callable: Set<string>) => {
  const filesSpent = agent.ferocity.counts.some(c => !c.startsWith('files.')) && (workspaceCounted.get(runId) ?? 0) >= WORKSPACE_COUNTED;
  // A tool whose last call failed and hasn't worked since is broken until fixed
  // (drive.edit_doc failed once and kept the LinkedIn agent nudged four times).
  const broken = new Set(toolHealth(agent.id).filter(h => h.last_fail && (!h.last_ok || h.last_fail > h.last_ok)).map(h => h.tool));
  return agent.ferocity.counts.some(c => callable.has(c) && !broken.has(c) && !(filesSpent && c.startsWith('files.')) && (failedInRun.get(`${runId}|${c}`)?.n ?? 0) < FAILS_PER_RUN);
};

// --- Live tool status (never from memory) ------------------------------------------

function healthOk(agentId: string, tool: string, at: number) {
  run(
    'INSERT INTO tool_health (agent_id, tool, last_ok) VALUES (?, ?, ?) ON CONFLICT(agent_id, tool) DO UPDATE SET last_ok = excluded.last_ok',
    agentId,
    tool,
    at,
  );
}
function healthFail(agentId: string, tool: string, at: number, error: string) {
  run(
    'INSERT INTO tool_health (agent_id, tool, last_fail, last_error) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id, tool) DO UPDATE SET last_fail = excluded.last_fail, last_error = excluded.last_error',
    agentId,
    tool,
    at,
    error.slice(0, 300),
  );
}

export function toolHealth(agentId: string) {
  return all<{ tool: string; last_ok: number | null; last_fail: number | null; last_error: string | null }>(
    'SELECT tool, last_ok, last_fail, last_error FROM tool_health WHERE agent_id = ?',
    agentId,
  );
}
