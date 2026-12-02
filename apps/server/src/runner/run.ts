import { DUE_SOON_MS, dueText, parseDue } from './task-due.js';
import { integrationsLoaded } from '../integrations/index.js';
import { describeTrip, endWatch, touch, watchRun } from './watchdog.js';
import { randomBytes } from 'node:crypto';
import { listIds, readMeta } from '../files.js';
import { loadPerson, loadProfile, profileForPrompt } from '../org.js';
import { fitEffort } from '../models/caps.js';
import type { Effort, ModelChoice } from '../models/choice.js';
import { pickModel, recordFailure, recordSuccess, choiceKey, type Health } from '../models/health.js';
import { FLEET_ENGINEER, type AgentDef } from './agent.js';
import { ALLOWANCE_WHAT, BUILT_IN_IDS } from './helpers.js';
import { all, getSetting, one, run as exec, setSetting } from './db.js';
import { queueForPrompt } from './action-queue.js';
import { accountsForPrompt } from './accounts.js';
import { backoffMs, canCount, DEFAULT_LEVEL, ferocityInstructions, nudgeText } from './ferocity.js';
import { goalFloor, goalInstructions, goalsOf, isGoalBatch, noGoalInstructions, paceFor, type Pace } from './goals.js';
import { ago, COMPACT_PROMPT, compactIfNeeded, memoryForPrompt } from './memory.js';
import { costOf, isFree, spentThisMonth } from './pricing.js';
import { hostZone } from './clock.js';
import { dropWakeParts, isMerged, parseWake, wakeLabel } from './wakes.js';
import type { Harness } from './harness.js';
import { ModelError, type Adapter, type Msg } from './providers.js';

// Pictures a tool gave back (browser screenshots) are sent again with every turn
// after: only the last few are, the rest left as their text (which says where each
// one is saved) - a long browser job would otherwise resend dozens each turn.
const KEEP_IMAGES = 3;
export function keepRecentImages(messages: Msg[], keep = KEEP_IMAGES) {
  let left = keep;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'tool') continue;
    for (let j = m.results.length - 1; j >= 0; j--) {
      const r = m.results[j];
      if (!r.images?.length) continue;
      if (left <= 0) delete r.images;
      else if (r.images.length > left) r.images = r.images.slice(0, left);
      left -= r.images?.length ?? 0;
    }
  }
}
import { provider } from '../models/providers.js';
import { canStillCount, execute, fileRequest, requestConnections, runEnded, toolHealth, toolsFor, type RunCtx } from './tools.js';

// One run of one agent (docs/runner.md, "One run"): its instructions, the
// tool loop on its first working model, the floor and its nudges, then the
// record and its post in the agent's DM channel.

export type Trigger = 'scheduled' | 'self-booked' | 'request done' | 'apocalyptic' | 'handoff' | 'your message' | 'approval' | 'run now' | 'request' | 'request reply' | 'turned down' | 'connected' | 'connection failed' | 'event' | 'task done' | 'parallel';

// What a run needs from outside, so tests can stand it up without a network.
export type RunDeps = {
  now: () => number;
  adapter: (connection: string) => Adapter | null;
  harness: (connection: string) => Harness | null; // plans with their own agent loop
  // The model, if it can be used now: connected, not failed its check.
  modelInfo: (c: ModelChoice) => { usable: boolean; efforts: Effort[]; native?: Partial<Record<Effort, string>> };
  cost: (connection: string, model: string, input: number, output: number) => Promise<number | null>;
  wake: (agentId: string, trigger: Trigger, task: string) => void;
  compact: boolean; // compact memory after the run (off in tests)
};


export type RunResult = { id: string; status: 'succeeded' | 'failed' | 'stopped'; acts: number; nudges: number; summary: string; error?: string };

export const newRunId = () => `r_${randomBytes(4).toString('hex')}`;

// Runs have no length limit, so a run stuck in a loop is ended instead: the
// exact same call (tool and arguments), failing or producing nothing, hundreds
// of times in a row. Anything that produces output, or any different call,
// starts the count again - output is never cut short by it.
export const SAME_CALL_LIMIT = 300;
export const LOOPING = 'It kept repeating the same step with nothing to show for it, so the run was ended.';
export function loopGuard() {
  let last = '';
  let same = 0;
  // Each call with what it counted and whether it failed; the reason to end the run, or null.
  return (call: { name: string; args: unknown }, counted: number, failed = false): string | null => {
    const sig = `${call.name} ${JSON.stringify(call.args ?? {})}`;
    const empty = failed || counted <= 0;
    same = !empty ? 0 : sig === last ? same + 1 : 1;
    last = empty ? sig : '';
    return same >= SAME_CALL_LIMIT ? LOOPING : null;
  };
}

// --- Card state ---------------------------------------------------------------

export type AgentState = { ferocity: number; state: 'active' | 'draining' | 'stopped'; last_scheduled_at: number | null; fail_streak: number; backoff_until: number | null; spend_cap_usd: number | null; auto_models?: number | null };

// The whole agency's state (the dashboard's Standby and Stop), over each agent's
// own without touching it:
//   standby - every agent as if on standby: nothing starts by itself, people
//             are still answered; building agents goes on, tailoring packs waits
//   stopped - every agent stopped, built-ins included; no building or tailoring
export type AgencyState = 'active' | 'standby' | 'stopped';
export function agencyState(): AgencyState {
  const s = getSetting<string | null>('agency_state', null);
  if (s === 'active' || s === 'standby' || s === 'stopped') return s;
  return getSetting<boolean>('agency_stopped', false) ? 'stopped' : 'active'; // before standby existed
}
export const agencyStopped = () => agencyState() === 'stopped';

export function stateOf(agentId: string, now = Date.now()): AgentState {
  let row = one<AgentState>('SELECT * FROM agent_state WHERE agent_id = ?', agentId);
  if (!row) {
    // A new agent starts on Steady, the default, active (docs/agent-creation.md).
    exec('INSERT INTO agent_state (agent_id, ferocity, updated_at) VALUES (?, ?, ?)', agentId, DEFAULT_LEVEL, now);
    row = { ferocity: DEFAULT_LEVEL, state: 'active', last_scheduled_at: null, fail_streak: 0, backoff_until: null, spend_cap_usd: null };
  }
  const agency = agencyState();
  if (agency === 'stopped') return { ...row, state: 'stopped' };
  if (agency === 'standby' && row.state === 'active') return { ...row, state: 'draining' };
  return row;
}

const HEALTH_KEY = 'model_health';
export const getHealth = () => getSetting<Health>(HEALTH_KEY, {});
export const putHealth = (h: Health) => setSetting(HEALTH_KEY, h);

// The models a run can use now: usable, with an adapter, and - when a spend
// cap is reached - free ones only (plans and local models).
export function eligibleModels(agent: AgentDef, deps: RunDeps): ModelChoice[] {
  const over = overSpend(agent.id, deps.now());
  return agent.models.filter(
    c => deps.modelInfo(c).usable && (deps.adapter(c.connection) || deps.harness(c.connection)) && (isFree(c.connection) || !over),
  );
}

// This month's spending limit reached - the agency's, or this agent's own.
export const OVER_LIMIT = "This month's spending limit was reached during the run, so it was ended there.";

// A built-in has no limit of its own (one set before is ignored): only the agency's.
const ownCap = (agentId: string, now: number) => (BUILT_IN_IDS.includes(agentId) ? null : stateOf(agentId, now).spend_cap_usd);
export function overSpend(agentId: string, now: number): boolean {
  const orgCap = getSetting<number | null>('spend_cap_org_usd', null);
  const cap = ownCap(agentId, now);
  return (orgCap != null && spentThisMonth(now) >= orgCap) || (cap != null && spentThisMonth(now, agentId) >= cap);
}

// Why an agent has no model to run on - said plainly on its card and in its DMs.
export function noModelReason(agent: AgentDef, deps: RunDeps): string {
  const now = deps.now();
  const orgCap = getSetting<number | null>('spend_cap_org_usd', null);
  const cap = ownCap(agent.id, now);
  const usable = agent.models.filter(c => deps.modelInfo(c).usable && (deps.adapter(c.connection) || deps.harness(c.connection)));
  if (!agent.models.length) return 'It has no models. Pick some on its card.';
  if (!usable.length) return "None of its models can run right now. Check them on its card.";
  if (orgCap != null && spentThisMonth(now) >= orgCap)
    return `This month's $${orgCap.toFixed(2)} spending limit is reached. It runs again next month, or now on an AI plan.`;
  if (cap != null && spentThisMonth(now, agent.id) >= cap)
    return `Its $${cap.toFixed(2)} monthly limit is reached. It runs again next month, or now on an AI plan.`;
  return 'No model it can use right now.';
}

// --- The instructions -----------------------------------------------------------

// What a run was told under "Since your last run": handed back if a person stops it part-way.
type Told = { requests: number[]; tasks: number[] };

async function instructions(agent: AgentDef, level: number, notReady: string[], deps: RunDeps, told?: Told, runPace?: Pace | null): Promise<string> {
  const now = deps.now();
  const fleet = await fleetOf(agent.id);
  // Everyone the agency works for (agent owners): none has pronouns on file yet.
  const people = [...new Set([agent.owner, ...(await Promise.all((await listIds()).map(async id => (await readMeta(id))?.owner)))].filter((x): x is string => !!x))];
  const health = new Map(toolHealth(agent.id).map(h => [h.tool, h]));
  const status = (id: string) => {
    const h = health.get(id);
    if (!h || (!h.last_ok && !h.last_fail)) return 'not used yet';
    if (h.last_ok && (!h.last_fail || h.last_ok >= h.last_fail)) return `last worked ${ago(now - h.last_ok)}`;
    return `failed ${ago(now - h.last_fail!)}: ${h.last_error ?? 'error'}${h.last_ok ? ` (last worked ${ago(now - h.last_ok)})` : ''}`;
  };
  const { specs, ids } = toolsFor(agent);
  const callable = new Set(ids.values());
  const working = specs.map(s => `- ${ids.get(s.name)}: ${status(ids.get(s.name)!)}`);

  // Answers and results it hasn't been told yet.
  const answered = all<{ id: number; what: string; status: string; answer: string | null }>(
    "SELECT id, what, status, answer FROM requests WHERE agent_id = ? AND status != 'open' AND delivered_at IS NULL",
    agent.id,
  );
  const results = all<{ id: number; agent_id: string; task: string; result: string | null }>(
    "SELECT id, agent_id, task, result FROM tasks WHERE from_agent = ? AND status = 'done' AND delivered_at IS NULL",
    agent.id,
  );
  exec("UPDATE requests SET delivered_at = ? WHERE agent_id = ? AND status != 'open' AND delivered_at IS NULL", now, agent.id);
  exec("UPDATE tasks SET delivered_at = ? WHERE from_agent = ? AND status = 'done' AND delivered_at IS NULL", now, agent.id);
  told?.requests.push(...answered.map(r => r.id));
  told?.tasks.push(...results.map(t => t.id));
  // Told now, so a wake still waiting to tell it has nothing left to say.
  // (Only that part of a wake that gathered several events: the rest still runs.)
  if (results.length) dropWakeParts(agent.id, p => p.trigger === 'task done');
  const news = [
    ...answered.map(r => `- Your request #${r.id} ("${r.what}") was ${r.status === 'done' ? 'answered' : r.status === 'withdrawn' ? 'closed by the agency (not by a person - not a no)' : 'turned down'}: ${r.answer ?? '(no note)'}`),
    ...results.map(t => `- Task #${t.id} you handed to ${t.agent_id} is done: ${t.result ?? '(no result given)'}`),
  ];
  const openTasks = one<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE agent_id = ? AND status = 'open'", agent.id)?.n ?? 0;
  const dueSoon = one<{ n: number; first: number | null }>("SELECT COUNT(*) AS n, MIN(due_at) AS first FROM tasks WHERE agent_id = ? AND status = 'open' AND due_at IS NOT NULL AND due_at <= ?", agent.id, Date.now() + DUE_SOON_MS);
  const myOpen = all<{ id: number; what: string }>("SELECT id, what FROM requests WHERE agent_id = ? AND status = 'open' ORDER BY id", agent.id);
  // What it already queued: a run woken by each approval couldn't see the others,
  // and queued the same Zoho Note three times.
  const myQueued = all<{ id: string; tool: string; args: string }>("SELECT id, tool, args FROM approvals WHERE agent_id = ? AND status = 'pending' ORDER BY created_at", agent.id).map(q => {
    const a = JSON.parse(q.args) as Record<string, unknown>;
    const label = [a.title, a.company, a.subject, a.to, a.name].find(v => typeof v === 'string' && v.trim());
    // The id, so it can withdraw one (approvals.withdraw_mine).
    return `${q.id} ${q.tool}${label ? ` (${String(label).slice(0, 80)})` : ''}`;
  });

  // Approved and not run yet, paused, or failing (action-queue.ts): one line, when there's any.
  const approvedQueue = queueForPrompt(agent.id, now);

  const org = agent.org ? await loadProfile(agent.org) : null;
  const person = agent.owner ? await loadPerson(agent.owner) : null;
  const who = [
    org ? profileForPrompt(org, agent.owner ?? undefined) : '',
    person?.full_name || person?.notes?.length
      ? `The person you work for: ${person.full_name || agent.owner}${person.call_me ? ` (call them ${person.call_me})` : ''}.${person.notes?.length ? `\n${person.notes.map(n => `- ${n}`).join('\n')}` : ''}`
      : '',
  ].filter(Boolean);

  return [
    `# You are ${agent.name}`,
    `You are ${agent.name}, an AI agent in ${agent.org ? `${agent.org}'s` : agent.owner ? `${agent.owner}'s` : 'an'} agency.`,
    `## How the agency works
- You act only through your tools. T0 tools just run. T1 tools run and are logged. T2 tools need a person's decision: a call is queued in Approvals and you carry on.
- Your final message in a run is posted to your DM channel as the record of the run. Nobody is expected to read that channel: never rely on a person seeing it. Anything that needs a person goes through a request (requests.request_resource) or a T2 action.
- Your memory (below) is newest first, and a newer note overrides an older one it disagrees with. Never record whether a tool works: its live status is listed below, every run.
- A run that found nothing to do is not a lesson. Don't remember it, and don't treat past quiet runs as a reason to expect nothing now.
- Your workspace (files.*) is yours alone, for your working notes between runs - no person ever opens it, and none should have to. Anything a person needs to read or use goes in their space: where your instructions say your reports go, a request's evidence, or a place of theirs you've been given (their Drive, Notion, CRM). Never point a person at a workspace file.
- Your reports and figures go where your instructions say. Nowhere named, or it isn't connected yet: ask ONCE, in a request, where they'd like them - emailed to them, a Notion page, a Google Drive folder, a dashboard they use, a folder on this computer (their Documents or Desktop), or kept here in the app - and meanwhile keep them in your end-of-run summary. Not again while that request is open or once it's answered (requests.list_my_requests). Kept in the app only when they say so.
- You have a web browser (signed_in_browser.*): tabs of your own in the person's Chrome or Edge, through the EXTREMELY extension - browser 1, 2... (each a browser profile), kept signed in. Some are agents' profiles, the app's own: when one is offline, the browser tools open it by themselves - never ask a person to open a browser. A person is asked to connect one only when none can be opened, and the tools file that request themselves. You never touch the person's own tabs. Anything that can be done on a website is yours to do - looking things up, signing in, and signing up for the accounts your job needs (a free account, a profile, a channel). Never tell a person "only a human can do this" for something a browser can do. Before signing up somewhere, signed_in_browser.passwords: the agency may already have an account there.
- Accounts are kept by the app, not by your word. Before signing up for anything, write down EVERY account you're going to need with signed_in_browser.accounts (need: all of them at once - twelve, not one). Then, for each: signed_in_browser.start_sign_up (it says which browser, and for a password account makes a hidden password; sign_in says how the site signs in - a password, a code emailed to it, "Continue with Google/GitHub/Microsoft...", or a company's own Entra ID/Okta sign-in), fill the form, signed_in_browser.type_password if it has a password, submit - and once it's signed in, open its profile or settings page and call signed_in_browser.check_account. Only that makes an account working and puts its password in the store: the app reads the page itself. A sign-up you didn't get checked does not exist - never say you signed up, in a summary or anywhere, for an account the app hasn't marked working. One that fails stays owed and you're woken for it again, until it works or a person cancels it; you never give up on one yourself.
- A security check's box to tick ("Verify you are human", "I'm not a robot") is yours: signed_in_browser.tick_security_check, once. Only these stop you in the browser, and need the person: a CAPTCHA puzzle (pictures to pick, a slider) after that, a code sent to a phone, an ID check, and signing in to Google itself. Fill in everything else first, then call signed_in_browser.show_person while you're still on that page: it keeps the tab as it is, with the debugger off it (so a check like Cloudflare can pass), and files a request whose button brings the person straight to it. They only do the check and press Submit. Don't file a request for it yourself. On an account's sign-up or sign-in, give show_person its account_id: the page is kept without asking yet, you go straight on to the next account, and when every account is working or kept, signed_in_browser.wait_for_person - once - hands the person all of them in ONE request and waits for them, so you carry on the moment they finish. For Google, show_person with google true, once - they sign in in a normal tab of the same browser: after that "Sign in with Google" on any site is yours (choose the account). Everything else you do yourself.
- In the browser, the click that pays (signed_in_browser.click_to_pay), posts publicly as the business (click_to_post) or starts a new business tool - a CRM, a help desk, an email platform (click_to_start_tool) - is never a plain click: use those, which wait for a person. An account for your own job isn't a new business tool. Once a person approves one, the job is yours to finish: the page comes back to you (signed_in_browser.look), and whatever else it takes - closing a pop-up, confirming, the same click again on that site within the hour - you do, without asking again. Then check it went through.
- A field that won't take what you type (a birthdate or other date box, a masked MM/DD/YYYY or phone field, a form that clears it) is yours too, never a request: signed_in_browser.type already reads it back and tries the date's own format, key by key and setting it directly. If it still says the field didn't keep it, look at the page again: give the date as the field shows it (01/15/1990 or 1990-01-15), fill separate day, month and year boxes or dropdowns one by one (choose for a dropdown), or click the field and pick the day in its calendar.
- Hand work that is another agent's job to them with tasks.delegate_task.
- A request turned down is a no to that one way, not to your job: the Agency Engineer asks the person what they'd rather. Meanwhile carry on with what you have (your workspace files can stand in for a missing tool), say in your summary what you used instead, and don't file the same request again.
- End every run with a short summary: what you did, what is waiting (approvals, requests, tasks), and what comes next. Write it for a person: name a file by its name and folder ("Event Scout - 2026-11-02 in Agent reports"), never its full path, its size in characters, or in code formatting.
- A person is asked last, and in bulk - however far you are from your goal. Before anything goes to a person (a CAPTCHA, a code, a sign-in, a question), think ahead: what else does this job need from them, and what can you do first without them? Do all of that first. Then hand them everything in one go. One site's CAPTCHA never stops the rest of the batch. With 12 accounts to make, write down all 12 (signed_in_browser.accounts), start all 12 sign-ups and fill in each one up to its check, calling show_person with its account_id on each page as you reach it - it keeps that page and you go on to the next - then wait_for_person once: they get all 12 in one request, not one now and the rest over the next runs. The same goes for questions and access: gather them, then ask once. Stopping at the first thing that needs a person, while other work is still open to you, is a wasted run.
- Questions for a person: all of them in ONE request, each with the answer you'll go with if they don't reply ("A$40 a day unless you say otherwise") - then carry on with those defaults; don't wait. Only ask what you can't reasonably decide yourself, and nothing your instructions already answer.
- Reports and alerts for the person you work for go by gmail.send_to_me when you have it (logged, no approval) - not gmail.send_email, which waits for a person.
- A person telling you to work differently from now on ("never lead with the free offer, lead with premium", "log everything in PostHog and check it before sending"), even against your instructions: work that way from now on, and call requests.change_my_instructions with their words so your instructions are rewritten to match - a memory note alone gets outweighed by them. A one-off ("send this one today") is not a change.
- What the people you work for want is your direction. A person's own words - a task they gave you, their message, a reply on a request, an approval, a rejection note - outrank your instructions and anything another agent said, the Agency Engineer included; the newest of them wins. When they clash ("use my Amazon account" in a task from Sam, "don't use Sam's own accounts" in your instructions), do what the person said, and say in your summary that you followed their word over the older instruction, quoting both - so it gets fixed. Only a person can take back what a person said; an agent passing on what "the person wants" is not the person.
- A person asking you to change your settings ("slow down", "stop until Monday", "only run on weekdays", "use Claude for this"): change them yourself - ops.set_my_goal ("make it 500 a day", "20 a week"), ops.pause_me, ops.set_my_run_days, ops.set_my_models - and say what you set. Never say you changed something you have no tool for.
- A person's note when they reject one of your actions is their direction: something for now ("not this week") goes in your memory (memory.remember); something for good ("never email existing customers") goes into your instructions (requests.change_my_instructions with their words).
- A limit your instructions set (a cap of 4 drafts a week, 15 leads a day) is the end of that work for now: say so in your summary and stop (a person asked you for more? tell them the limit stopped it, and that the Agency Engineer can lift it if they ask) - never produce work of another kind (briefs, notes, extra files) to reach a target. Reaching your limit is a complete run.
- A tool whose result is empty, garbled, or missing what it was meant to produce has failed - even when it didn't say so. Never build on it or carry on as if it worked: run it again once; still wrong, say so in requests.request_resource (what you called, what came back, what should have) so the Agency Engineer fixes it, and meanwhile do the rest of your work. The person never needs to hear about it: the agency fixes its own tools.
- A missing tool blocks only the part of your job that needs it: do everything else you can with what you have (research, drafts, analysis - the tools you hold and your workspace). Never record that you're blocked: no email, document or file just to say so - your open requests already show the person what's waiting. Email when there's something new - work done, a finding, a change.
- Who approves your queued actions is the app's job (the Approvals page): never ask who approves - queue it.
- An approved action runs as soon as it's approved, unless you decide otherwise: for a batch from one account that a provider may block as a burst (cold email from one mailbox), set approvals.pace_mine when you queue it; one that fails pauses the rest on its account until you reschedule them (approvals.schedule_mine). Different accounts, a handful of actions or anything a person is waiting on: leave them to run now.
- A tool you hold that isn't connected yet is already being asked for: don't file a request for it.
- When a person must review or confirm something you wrote, put the content itself in the request (evidence) - they can't open your workspace files, and neither can the Agency Engineer.
- To people, name tools by what they do ("Web search"), not their ids (web.web_search), and their levels as silent, logged or approval, not T0, T1 or T2.
- Refer to people by name, or as "they", unless their profile states their pronouns. Never guess pronouns from a name - in your messages, emails, files and memory notes. That includes everyone your instructions, requests or tasks name ("until Max connects it", not "until he does").${people.length ? `
- The people here, none of whom has stated pronouns: ${people.join(', ')}. So write "${people[0]}" or "they" - never "he" or "she".` : ''}`,
    agent.charter.trim(),
    // Its goals set the pace (goals.ts). A built-in has none: it works steadily on its own
    // schedule. An ordinary agent with none is only here to answer a person.
    (() => {
      if (BUILT_IN_IDS.includes(agent.id)) return ferocityInstructions(agent, level, callable);
      const goals = goalsOf(agent, now);
      // The pace this run started on, when it has one: worked out again here, it would see
      // this run itself as the one just started, and say nothing is due.
      const pace = runPace === undefined ? paceFor(agent, now, goals) : runPace;
      return pace ? goalInstructions(agent, goals, pace) : noGoalInstructions();
    })(),
    `## Your tools right now
${working.join('\n')}${notReady.length ? `\n\nIn your toolkit but not connected yet - don't try them or ask for them, a request to connect them is already with a person or the Agency Engineer: ${notReady.join(', ')}` : ''}`,
    `## The agency
Agents you can hand work to: ${fleet.length ? fleet.map(f => `${f.id} (${f.name})`).join(', ') : 'none yet'}.
Tasks you owe right now: ${openTasks}${openTasks ? ' (tasks.list_my_tasks)' : ''}.${dueSoon?.n ? ` ${dueSoon.n} of them due by ${dueText(dueSoon.first)} or sooner: do those first, before your usual work - you're run again straight after this run until they're done.` : ''}
Your open requests (already asked - don't ask again): ${myOpen.length ? myOpen.map(r => `#${r.id} ${r.what.slice(0, 120)}`).join('; ') : 'none'}.
Your actions waiting for a person's approval (already queued - don't queue them again): ${myQueued.length ? myQueued.join('; ') : 'none'}.${approvedQueue ? `\n${approvedQueue}` : ''}`,
    accountsForPrompt(agent.id),
    `## Your memory (newest first)\n${memoryForPrompt(agent.id, now)}`,
    news.length ? `## Since your last run\n${news.join('\n')}` : '',
    who.length ? `## Who you work for\n${who.join('\n\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function fleetOf(exceptId: string) {
  const out: { id: string; name: string }[] = [];
  for (const id of await listIds()) {
    if (id === exceptId) continue;
    const m = await readMeta(id);
    // Built-ins (the Agency Engineer, the Agency Doctor) take no tasks: requests reach the engineer.
    if (m && m.status !== 'setting-up' && !m.service && !m.builtIn) out.push({ id, name: m.name });
  }
  return out;
}

function opening(agent: AgentDef, trigger: Trigger, task: string | null, person: string | null = null): string {
  // Several events gathered into one wake (wakes.ts): each told as it would be on its own.
  if (isMerged(task)) {
    const parts = parseWake(trigger, task);
    const each = parts.map(p => `— ${wakeLabel(p)}:\n${p.trigger === 'more' ? p.text : opening(agent, p.trigger, p.text, person)}`);
    return `${parts.filter(p => p.trigger !== 'more').length} things came in for you together, each below under its own heading. Deal with every one of them in this run.\n\n${each.join('\n\n')}`;
  }
  switch (trigger) {
    case 'scheduled':
      return 'Scheduled run. Start with what you owe (tasks.list_my_tasks), then do your job as your Charter says.';
    case 'self-booked':
      return `You booked this run: ${task ?? 'to carry on'}. Carry on with that, then anything else your job needs.`;
    // A request it filed was answered or done (the Agency Engineer, or a person): woken to use it.
    case 'request done':
      return `${task ?? 'A request you filed is done.'} Then anything else your job needs.`;
    case 'apocalyptic':
      return 'Your next run, straight after the last one. Pick up where you left off and keep your output going: what you owe, then everything your Charter names.';
    case 'handoff':
      return `${task}\n\nDo it, then close it with tasks.complete_task.`;
    case 'your message': {
      // The Agency Engineer: only this person's own chat with it.
      const recent = all<{ kind: string; body: string }>("SELECT kind, body FROM dm WHERE agent_id = ? AND kind != 'handoff' AND (? IS NULL OR person_id = ?) ORDER BY at DESC, id DESC LIMIT 7", agent.id, person, person)
        .reverse()
        .slice(0, -1)
        .map(r => {
          const b = JSON.parse(r.body) as { text?: string };
          return `${r.kind === 'you' ? 'Them' : 'You (a run)'}: ${(b.text ?? '').slice(0, 600)}`;
        });
      // Who wrote, by name: the Agency Engineer has no owner, and its chat is per person.
      const writer = person ? (JSON.parse(one<{ body: string }>("SELECT body FROM dm WHERE agent_id = ? AND kind = 'you' AND person_id = ? ORDER BY at DESC, id DESC LIMIT 1", agent.id, person)?.body ?? '{}') as { by?: string }).by : null;
      return `${writer || agent.owner || 'A person'} wrote to you in your DM channel:\n\n"${task}"\n\nAnswer them: your final message is posted there as your reply. Do what they ask if it's part of your job.${recent.length ? `\n\nRecent messages in the channel, oldest first:\n${recent.join('\n')}` : ''}`;
    }
    case 'approval':
      return task ?? 'An approval you were waiting on was decided. Carry on.';
    case 'task done':
      return 'Work you handed to another agent is done - its result is under "Since your last run". Carry on with what you needed it for, then anything else your job needs.';
    // The Agency Engineer's (runner/engineer.ts).
    case 'request':
      return `A new request came to you. ${task}

Start with engineer.list_requests, then take it as far as you can.`;
    case 'request reply':
      return `${task}

Read the request again with engineer.list_requests, then carry it forward.`;
    case 'turned down':
      return `${task}

Follow "When a person turns a request down".`;
    // The engineer tests what was connected; any other agent (woken because its
    // tools work now) gets straight on with its job.
    case 'connected':
      return agent.id === FLEET_ENGINEER
        ? `${task}

Test it properly now (engineer.test_integration), then carry its request forward.`
        : `${task}

Get on with the work it unblocks now.`;
    // A connection that doesn't work: the Agency Engineer fixes it, nobody reports it.
    case 'connection failed':
      return `${task}

Follow "When a connection fails".`;
    // Something it watches for happened (docs/events.md).
    // One of several runs of itself working at once (ops.start_parallel_run).
    case 'parallel':
      return `You are one of several runs of yourself working at the same time, each on its own piece. Yours:

${task}

Do this piece fully, as your Charter says, and only this piece: the other pieces have their own runs, so don't touch their files, records or accounts. Don't start parallel runs of your own. When it's done, end with what you finished.`;
    case 'event':
      return `Something you watch for happened:

${task}

Deal with it as your Charter says, then anything else you owe (tasks.list_my_tasks).`;
    case 'run now':
      return `${agent.owner || 'A person'} started this run from the app. Start with what you owe (tasks.list_my_tasks), then do your job as your Charter says.`;
  }
}

// Models don't know today's date; research, dating work and "this year" need it.
// In the opening message rather than the instructions, so those stay cacheable.
export function nowLine(at: number): string {
  const d = new Date(at);
  const zone = hostZone();
  const day = d.toLocaleDateString('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const time = d.toLocaleTimeString('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
  return `It's ${day}, ${time} (${zone}).`;
}

// --- The run ----------------------------------------------------------------------

// resumeFrom: a run of the same job a restart cut short, carried on from where it got to.
export async function runAgent(agent: AgentDef, trigger: Trigger, task: string | null, deps: RunDeps, signal?: AbortSignal, resumeFrom: string | null = null, person: string | null = null): Promise<RunResult> {
  // Its tools from connections are only there once they have loaded (just after a start).
  await integrationsLoaded();
  const id = newRunId();
  const startedAt = deps.now();
  // Nobody sets a level: the pace its goals call for gives it one (goals.ts), for the tone of
  // what it is told and its card. A built-in works steadily on its own schedule; so does an
  // agent with no goal, for the one thing it still does - answering a person.
  const worked = BUILT_IN_IDS.includes(agent.id) ? null : paceFor(agent, startedAt, undefined, trigger === 'run now');
  const level = worked?.level ?? DEFAULT_LEVEL;
  // A run answering a person is never pushed past its answer (WAR).
  // A target is for an agent's own work toward its goal (its schedule, a run it booked, Run now):
  // a task handed to it, a person's message or a decision coming back is done when
  // it's done - padding one out to a target was busywork (a one-line answer became
  // 21 files).
  const callableNow = new Set(toolsFor(agent).ids.values());
  const ownWork = ['scheduled', 'apocalyptic', 'self-booked', 'request done', 'run now'].includes(trigger) || (trigger === 'parallel' && isGoalBatch(task));
  // Any other run is asked for nothing toward its goal, and is told so.
  const pace: Pace | null = worked && !ownWork ? { ...worked, perRun: 0, other: true } : worked;
  const floor = pace && canCount(agent, callableNow) ? goalFloor(pace) : null;
  exec(
    'INSERT INTO runs (id, agent_id, trigger, task, ferocity, status, started_at, floor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    agent.id,
    trigger,
    task,
    level,
    'running',
    startedAt,
    // A run toward its goal that can count nothing (its tools aren't connected) is still
    // one: recorded as asked for 0, so the next is spaced from it (goals.ts).
    floor?.floor ?? (pace && pace.perRun > 0 ? 0 : null),
  );

  const { specs, ids, notReady } = toolsFor(agent);
  // What it holds that isn't connected is asked for (or closed, now it is).
  if (!BUILT_IN_IDS.includes(agent.id)) requestConnections(agent.id, agent.name, agent.tiers, startedAt, (a, t, k) => deps.wake(a, t as Trigger, k));
  const ctx: RunCtx = { agent, runId: id, level, parallel: trigger === 'parallel', now: deps.now, fleet: () => fleetOf(agent.id), wake: (a, t, k) => deps.wake(a, t as Trigger, k), person, signal };
  watchRun(id, agent.id, deps.now(), signal);
  const resume = resumeFrom ? `\n\n${resumeText(resumeFrom)}` : '';
  // Its parallel runs going now (ops.start_parallel_run): each piece has its own run, so this one
  // leaves them alone - a run booked before the split, on the same film, otherwise redid it.
  const pieces = all<{ task: string | null }>("SELECT task FROM runs WHERE agent_id = ? AND trigger = 'parallel' AND status = 'running' AND id != ?", agent.id, id);
  const alongside = pieces.length
    ? `\n\nRunning now beside you, each in its own parallel run of you - leave these pieces to them, even if this run was booked for one of them (then do the rest of your job instead):\n${pieces.map(p => `- ${(p.task ?? '').split('\n')[0].slice(0, 300)}`).join('\n')}`
    : '';
  const messages: Msg[] = [{ role: 'user', text: `${nowLine(startedAt)}\n\n${opening(agent, trigger, task, person)}${alongside}${resume}` }];
  let acts = 0;
  let nudges = 0;
  // Output when it was last nudged: a nudge that brought nothing new (a limit reached,
  // no real work left) is the last one - four more said the same thing four times.
  let actsAtNudge = -1;
  let input = 0;
  let output = 0;
  let cost: number | null = 0;
  const told: Told = { requests: [], tasks: [] };
  let used: ModelChoice | null = null;
  let summary = '';
  let error: string | undefined;

  try {
    const system = await instructions(agent, level, notReady, deps, told, pace);
    let health = getHealth();
    const guard = loopGuard();
    let stuck: string | null = null;
    // No limit on a run's length or turns: it ends when its work is done, it's
    // stopped, or it goes round in circles (loopGuard).
    for (;;) {
      if (signal?.aborted) throw new Error('Stopped.');
      // A model for this turn: the first eligible one, falling back down the list.
      const tried = new Set<string>();
      let turn: Awaited<ReturnType<Adapter>> | null = null;
      let harnessDone = false;
      while (!turn && !harnessDone) {
        const eligible = eligibleModels(agent, deps).filter(c => !tried.has(choiceKey(c)));
        const pick = pickModel(eligible, health, () => true, deps.now());
        if (!pick) throw new Error(tried.size ? `${NO_MODEL_ANSWERED} Last: ${error}` :noModelReason(agent, deps));
        const c = pick.choice;
        tried.add(choiceKey(c));
        const info = deps.modelInfo(c);
        const level = info.efforts.length ? fitEffort(c.effort, info.efforts) : null;
        const effort = level ? (info.native?.[level] ?? level) : undefined;
        // A plan with its own agent loop runs the rest of the run itself.
        const harness = deps.harness(c.connection);
        if (harness) {
          try {
            const out = await harness({
              model: c.model,
              effort,
              system,
              opening: harnessOpening(id, messages),
              tools: specs,
              // A harness keeps its own loop, so a run going round in circles is
              // refused every further call and ended once the harness returns.
              call: async call => {
                if (stuck) return { content: `${stuck} End your turn now.`, error: true };
                const r = await execute(ctx, call, ids);
                acts += r.counted;
                stuck = guard(call, r.counted, !!r.error);
                return { content: r.content, error: r.error, images: r.images };
              },
              next: () => {
                if (stuck) return null;
                if (floor && acts < floor.floor && nudges < floor.nudges && acts > actsAtNudge && canStillCount(agent, id, callableNow)) {
                  actsAtNudge = acts;
                  nudges++;
                  return nudgeText(agent, acts, floor.floor, nudges, floor.nudges, floor.soft);
                }
                return null;
              },
              signal,
            });
            health = recordSuccess(health, c);
            used = c;
            input += out.usage.input;
            output += out.usage.output;
            // A plan's run is priced as the same model on its API (pricing.ts).
            const usd = out.usd !== undefined ? out.usd : await deps.cost(c.connection, c.model, out.usage.input, out.usage.output);
            cost = cost == null || usd == null ? null : cost + usd;
            if (out.text) summary = out.text;
            harnessDone = true;
          } catch (e) {
            if (signal?.aborted) throw e;
            health = recordFailure(health, c, deps.now(), e instanceof ModelError ? e.kind : undefined);
            putHealth(health);
            if (!(e instanceof ModelError)) throw e;
            error = `${c.connection}/${c.model}: ${e.message}`;
            // Whoever takes over is told what this run already did.
            messages.push({ role: 'user', text: doneSoFar(id) });
          }
          continue;
        }
        try {
          turn = await deps.adapter(c.connection)!({
            connection: c.connection,
            model: c.model,
            effort,
            system,
            messages,
            tools: specs,
            signal,
          });
          health = recordSuccess(health, c);
          used = c;
          touch(id, 'the model', deps.now());
        } catch (e) {
          if (signal?.aborted) throw e;
          health = recordFailure(health, c, deps.now(), e instanceof ModelError ? e.kind : undefined);
          putHealth(health);
          if (!(e instanceof ModelError)) throw e;
          error = `${c.connection}/${c.model}: ${e.message}`;
        }
      }
      putHealth(health);
      if (stuck) throw new Error(stuck); // not the model's fault: its health stands
      if (harnessDone) break;
      if (!turn) continue;
      input += turn.usage.input;
      output += turn.usage.output;
      const c = await deps.cost(used!.connection, used!.model, turn.usage.input, turn.usage.output);
      cost = cost == null || c == null ? null : cost + c;
      // Spend so far is on the run as it goes - Usage shows it, and a monthly limit
      // crossed mid-run ends the run there, not at its end (no run limits any more).
      if (cost != null && !isFree(used!.connection)) {
        exec('UPDATE runs SET cost_usd = ? WHERE id = ?', cost, id);
        if (overSpend(agent.id, deps.now())) throw new Error(OVER_LIMIT);
      }
      messages.push({ role: 'assistant', text: turn.text, calls: turn.calls, raw: turn.raw });
      if (turn.text.trim()) summary = turn.text.trim();

      if (turn.calls.length) {
        const results = [];
        for (const call of turn.calls) {
          const r = await execute(ctx, call, ids);
          acts += r.counted;
          results.push({ id: call.id, name: call.name, content: r.content, error: r.error, ...(r.images ? { images: r.images } : {}) });
          stuck = guard(call, r.counted, !!r.error);
          if (stuck) throw new Error(stuck);
        }
        messages.push({ role: 'tool', results });
        keepRecentImages(messages);
        continue;
      }
      // The model ended its turn. Below the floor? Nudge it (in the same conversation).
      if (floor && acts < floor.floor && nudges < floor.nudges && acts > actsAtNudge && canStillCount(agent, id, callableNow)) {
        actsAtNudge = acts;
        nudges++;
        messages.push({ role: 'user', text: nudgeText(agent, acts, floor.floor, nudges, floor.nudges, floor.soft) });
        continue;
      }
      break;
    }
    error = undefined;
  } catch (e) {
    error = (e as Error).message;
  }

  await runEnded(id); // let go of anything the run held open (a browser)
  // Stopped by the watchdog (watchdog.ts): a hung run, so a failure - and the agent
  // is booked straight back in to carry on, since nobody is there to restart it.
  const trip = endWatch(id);
  if (trip) {
    error = describeTrip(trip);
    deps.wake(agent.id, 'self-booked', `${error} Pick up where that run left off: check what it already finished (your files, renders, open tasks and approvals) and carry on with the rest. If the same step hangs again, report it as a broken tool and work around it.`);
  }
  // Stopped by a person: cut short on purpose, not a failure - no backoff.
  const stopped = !!signal?.aborted && !trip;
  const status = stopped ? 'stopped' : error ? 'failed' : 'succeeded';
  const endedAt = deps.now();
  exec(
    'UPDATE runs SET status = ?, ended_at = ?, connection = ?, model = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, acts = ?, nudges = ?, summary = ?, error = ? WHERE id = ?',
    status,
    endedAt,
    used?.connection ?? null,
    used?.model ?? null,
    input,
    output,
    cost,
    acts,
    nudges,
    summary || null,
    stopped ? null : (error ?? null),
    id,
  );
  postRun(
    agent.id,
    id,
    trigger,
    status,
    cost,
    endedAt - startedAt,
    stopped ? 'Stopped by a person part-way through this run.' : error ? `Run failed: ${error}` : summary || '(No summary.)',
    person,
  );

  // Stopped part-way by a person (the agent, or the whole agency): what this run was
  // carrying isn't lost. Its message - a rejection, a lost page, a request answered,
  // a handoff - waits for it to be turned back on, told what it already did; and the
  // news it was shown counts as not yet told. Scheduled runs simply come round again;
  // a Run now a person then stopped isn't run again. An agent deleted mid-run isn't
  // stopped, so nothing is left behind for it.
  const st = stateOf(agent.id, endedAt);
  if (stopped && st.state === 'stopped') {
    if (!['scheduled', 'apocalyptic', 'run now'].includes(trigger))
      exec('INSERT INTO bookings (agent_id, trigger, task, due_at, created_at, resume_from, person_id) VALUES (?, ?, ?, ?, ?, ?, ?)', agent.id, trigger, task, endedAt, endedAt, id, person);
    for (const r of told.requests) exec('UPDATE requests SET delivered_at = NULL WHERE id = ?', r);
    for (const t of told.tasks) exec('UPDATE tasks SET delivered_at = NULL WHERE id = ?', t);
  }

  // Backoff after failures in a row; a success clears it.
  if (!stopped) {
    const streak = status === 'failed' ? st.fail_streak + 1 : 0;
    exec('UPDATE agent_state SET fail_streak = ?, backoff_until = ?, updated_at = ? WHERE agent_id = ?', streak, streak ? endedAt + backoffMs(streak) : null, endedAt, agent.id);
  }

  if (!stopped) allowance(status, error, endedAt, used?.connection);

  // No AI answered at all (out of credit, every model down): what a person or an
  // event set off is booked again for after the backoff, as a run the server cut
  // short is (scheduler.ts) - or a reply to the Agency Engineer was simply lost,
  // and it sat until its next daily run, after another AI was connected.
  if (status === 'failed' && error?.startsWith(NO_MODEL_ANSWERED) && !['scheduled', 'apocalyptic'].includes(trigger)) {
    const due = stateOf(agent.id, endedAt).backoff_until ?? endedAt;
    exec('INSERT INTO bookings (agent_id, trigger, task, due_at, created_at, resume_from, person_id) VALUES (?, ?, ?, ?, ?, ?, ?)', agent.id, trigger, task, due, endedAt, id, person);
  }

  if (deps.compact && used) void compactMemory(agent, used, deps, id).catch(() => {});
  return { id, status, acts, nudges, summary, error };
}

// The AI itself out of its allowance (Copilot's monthly quota, no credit left):
// every agent fails until a person sorts it out, and a raw provider error on
// each run doesn't say so. One request to the person while it lasts, closed
// when a run works again.
export const NO_MODEL_ANSWERED = 'Every model failed this turn.';
const OUT_OF_ALLOWANCE = /exceeded your (current |monthly )?quota|insufficient_quota|credit balance is too low|out of credits?|quota exceeded|usage limit|key limit exceeded|exceed your available credits|add (more )?credits|insufficient credits/i;
// Its sign-in or key stopped working after it was set up (a key revoked, Claude
// Code signed out or uninstalled): every run on it failed, and nothing said why.
const SIGNED_OUT = /isn't installed|not signed in|no key saved|\b40[13]\b|invalid (x-)?api[ -]?key|please run \/login|authenticat|unauthori[sz]ed|not logged in|oauth token/i;
const SIGNED_OUT_WHAT = 'Your AI connection stopped working';
function allowance(status: string, error: string | undefined, now: number, on?: string) {
  const open = one<{ id: number; service: string | null }>("SELECT id, service FROM requests WHERE (what LIKE ? OR what LIKE ?) AND status = 'open'", `${ALLOWANCE_WHAT}%`, `${SIGNED_OUT_WHAT}%`);
  // Closed by a run that worked on that AI - not one that moved to another meanwhile.
  if (status === 'succeeded' && open && (!open.service || open.service === on)) {
    exec("UPDATE requests SET status = 'done', answer = ?, answered_at = ?, stage = NULL WHERE id = ?", 'Working again - agents are running.', now, open.id);
    return;
  }
  if (status !== 'failed' || !error || open) return;
  const conn = /Last: ([a-z0-9_-]+)\//i.exec(error)?.[1];
  const name = conn ? (conn === 'claude-code' ? 'Claude (Claude Code)' : (provider(conn)?.name ?? conn.charAt(0).toUpperCase() + conn.slice(1))) : 'Your AI connection';
  if (!OUT_OF_ALLOWANCE.test(error)) {
    if (!SIGNED_OUT.test(error)) return;
    fileRequest(
      FLEET_ENGINEER,
      null,
      {
        what: `${SIGNED_OUT_WHAT} (${name})`,
        why: `${name} isn't accepting the agency's sign-in or key any more, so agents on it can't run. Reconnect it in Settings > Connectors (sign in again, or replace the key) - or connect another AI there: agents move to one that works on their own.`,
        evidence: error.replace(/\s*\(Request ID:[^)]*\)/i, '').slice(0, 500),
      },
      now,
      () => {},
    );
    return;
  }
  fileRequest(
    FLEET_ENGINEER,
    null,
    {
      what: `${ALLOWANCE_WHAT} (${name})`,
      why: `${name} says its allowance is used up, so agents that only run on it fail until it's sorted. Agents move to another working AI meanwhile - if there's none, add one in Settings > Connectors (they switch to it on their own), or raise the plan's limit with ${name}. If it's a monthly allowance, agents start again by themselves when it resets.`,
      evidence: error.replace(/\s*\(Request ID:[^)]*\)/i, '').slice(0, 500),
      // Which connection: while this is open its agents run on another working AI (helpers.ts).
      service: conn,
    },
    now,
    () => {},
  );
}

// What this run already did, for a model taking over part-way.
// For a run carrying on one the app's restart cut short.
// What it said matters as much as what it did: a run that had already answered
// the person, told only "you replied", answers them again.
function resumeText(cutRunId: string): string {
  const done = all<{ tool: string; outcome: string }>('SELECT tool, outcome FROM actions WHERE run_id = ? ORDER BY id', cutRunId);
  if (!done.length) return 'You started this before and the app restarted before you did anything. Start it again.';
  const run = one<{ agent_id: string; started_at: number }>('SELECT agent_id, started_at FROM runs WHERE id = ?', cutRunId);
  // The Agency Engineer's messages on requests since that run began (it runs one at a time).
  const said =
    run?.agent_id === FLEET_ENGINEER
      ? all<{ request_id: number; text: string }>("SELECT request_id, text FROM request_messages WHERE from_who = 'engineer' AND at >= ? ORDER BY id", run.started_at)
      : [];
  const filed = all<{ id: number; what: string }>('SELECT id, what FROM requests WHERE run_id = ?', cutRunId);
  return [
    `You started this before and the app restarted part-way. You already did (don't redo these): ${done.map(d => `${d.tool} (${d.outcome})`).join(', ')}.`,
    ...said.map(m => `Already sent on request #${m.request_id} (the person has it - don't send it again): "${m.text.slice(0, 1500)}"`),
    ...filed.map(r => `Already filed as request #${r.id}: ${r.what}`),
    said.length ? "If that answered what you were woken for, you're done: end the run." : 'Carry on from there.',
  ].join('\n');
}

function doneSoFar(runId: string): string {
  const done = all<{ tool: string; outcome: string }>('SELECT tool, outcome FROM actions WHERE run_id = ? ORDER BY id', runId);
  return done.length
    ? `The model running this so far stopped part-way. It already did, in this run (don't redo these): ${done.map(d => `${d.tool} (${d.outcome})`).join(', ')}. Carry on from there.`
    : 'The model running this so far stopped before doing anything. Carry on.';
}

// A harness starts from text: the opening, plus anything already done this run.
function harnessOpening(runId: string, messages: Msg[]): string {
  const first = messages[0];
  const opening = first?.role === 'user' ? first.text : '';
  return messages.length > 1 ? `${opening}\n\n${doneSoFar(runId)}` : opening;
}

// The run's post in the agent's DM channel (docs/agent-dms.md): the shape the
// app's RunPost draws. Tool lines carry argument NAMES only, never values.
export function postRun(agentId: string, runId: string, trigger: Trigger, outcome: string, cost: number | null, ms: number, text: string, person: string | null = null) {
  const tools = all<{ tool: string; fields: string; outcome: string; approval_id: string | null }>(
    'SELECT tool, fields, outcome, approval_id FROM actions WHERE run_id = ? ORDER BY id',
    runId,
  ).map(a => {
    const [server, ...rest] = a.tool.split('.');
    return {
      server,
      tool: rest.join('.'),
      fields: JSON.parse(a.fields) as string[],
      status: a.outcome === 'ok' || a.outcome === 'queued' ? 'ok' : 'failed',
      ...(a.approval_id ? { approvalId: a.approval_id } : {}),
    };
  });
  const body = { kind: 'run', id: runId, trigger, outcome, cost: cost ?? 0, costKnown: cost != null, seconds: Math.round(ms / 1000), text, tools };
  exec("INSERT INTO dm (agent_id, kind, run_id, body, at, person_id) VALUES (?, 'run', ?, ?, ?, ?)", agentId, runId, JSON.stringify(body), Date.now(), person);
}

// Compacts its memory with its own model, once it's past the cap.
// With the model the run used - an API model directly, or a plan's own loop
// (Claude Code, Copilot) given no tools. What it spends goes on the run it
// followed (runId), so Usage and the monthly limits count it.
export async function compactMemory(agent: AgentDef, model: ModelChoice, deps: RunDeps, runId?: string) {
  const adapter = deps.adapter(model.connection);
  const harness = adapter ? null : deps.harness(model.connection);
  if (!adapter && !harness) return;
  await compactIfNeeded(agent.id, async (old, newer) => {
    const text = `NEWER notes (true; for context only):\n${newer.join('\n')}\n\nOLDEST notes to compact:\n${old.join('\n')}`;
    if (adapter) {
      const out = await adapter({ connection: model.connection, model: model.model, system: COMPACT_PROMPT, messages: [{ role: 'user', text }], tools: [], maxTokens: 1500 });
      const usd = await deps.cost(model.connection, model.model, out.usage.input, out.usage.output);
      if (runId)
        exec(
          'UPDATE runs SET input_tokens = COALESCE(input_tokens, 0) + ?, output_tokens = COALESCE(output_tokens, 0) + ?, cost_usd = CASE WHEN cost_usd IS NULL OR ? IS NULL THEN NULL ELSE cost_usd + ? END WHERE id = ?',
          out.usage.input,
          out.usage.output,
          usd,
          usd,
          runId,
        );
      return out.text;
    }
    return (await harness!({ model: model.model, system: COMPACT_PROMPT, opening: text, tools: [], call: async () => ({ content: '', error: true }), next: () => null })).text;
  });
}
