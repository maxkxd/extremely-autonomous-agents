import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from '../paths.js';

// The runner's store (docs/runner.md): one SQLite file on the organization's
// host. Everything about running agents lives here - their card state, runs,
// the actions they took, memory, DM posts, requests, tasks, approvals,
// bookings and spend. Agent definitions stay as files (files.ts).

const FILE = join(DATA_DIR, 'agency.db');

let db: DatabaseSync | null = null;

// path: ':memory:' for tests.
export function openDb(path = FILE): DatabaseSync {
  if (db) return db;
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Columns added after a store may already exist.
  for (const sql of [
    // A task's deadline, when it was given one (tasks.ts): it runs the agent sooner until met.
    'ALTER TABLE tasks ADD COLUMN due_at INTEGER',
    'ALTER TABLE approvals ADD COLUMN note TEXT',
    'ALTER TABLE approvals ADD COLUMN result TEXT',
    // When an approved action runs (action-queue.ts): its state, when it's due, the
    // account it's sent as, whether it waited past its approval (deferred), why it
    // waits (plan), when it ran, and when its agent was told how it went.
    'ALTER TABLE approvals ADD COLUMN exec_state TEXT',
    'ALTER TABLE approvals ADD COLUMN due_at INTEGER',
    "ALTER TABLE approvals ADD COLUMN account TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE approvals ADD COLUMN deferred INTEGER',
    'ALTER TABLE approvals ADD COLUMN plan TEXT',
    'ALTER TABLE approvals ADD COLUMN ran_at INTEGER',
    'ALTER TABLE approvals ADD COLUMN told_at INTEGER',
    'CREATE INDEX IF NOT EXISTS approvals_exec ON approvals(exec_state, due_at)',
    // Requests: where each stands (docs/requests.md) - engineer (the Agency Engineer
    // has it), waiting_you (it asked you something), approval (its go-live waits on
    // you), person (it handed it to you); null on ones from before routing.
    'ALTER TABLE requests ADD COLUMN stage TEXT',
    // A run booked again after a restart cut it short: the run it carries on.
    'ALTER TABLE bookings ADD COLUMN resume_from TEXT',
    // Who decided an approval and answered a request (access.ts): their name and id.
    'ALTER TABLE approvals ADD COLUMN decided_by TEXT',
    'ALTER TABLE approvals ADD COLUMN decided_by_id TEXT',
    'ALTER TABLE requests ADD COLUMN answered_by TEXT',
    'ALTER TABLE requests ADD COLUMN answered_by_id TEXT',
    // The connection a request waits for the person to connect (engineer.ask_for_connection).
    'ALTER TABLE requests ADD COLUMN waiting_on TEXT',
    // A new agent's setup (docs/requests.md): its connector requests filed as it was
    // added, the kind of service each is for (crm), and how much each helps it (1-5,
    // the Agency Engineer's call). The agent stays stopped, in setup, until first resumed.
    'ALTER TABLE requests ADD COLUMN setup INTEGER',
    // What a setup item is called on its agent's card, when the Agency Engineer changed it
    // from the person's answer ("Spreadsheet" for a "CRM" they don't use).
    'ALTER TABLE requests ADD COLUMN setup_name TEXT',
    'ALTER TABLE requests ADD COLUMN service TEXT',
    'ALTER TABLE requests ADD COLUMN stars INTEGER',
    'ALTER TABLE agent_state ADD COLUMN setup INTEGER',
    // 0: don't move it to working models when none of its own work (its card's switch; null = on).
    'ALTER TABLE agent_state ADD COLUMN auto_models INTEGER',
    // One request per connection (tools.ts): another agent's ask for a service that
    // already has an open request joins it - the request it joined (its stage 'joined').
    'ALTER TABLE requests ADD COLUMN joined_to INTEGER',
    // Each person's own chat with the Agency Engineer: who a message, and the run
    // answering it, belong to (null: the Engineer's own work, everyone's).
    'ALTER TABLE dm ADD COLUMN person_id TEXT',
    'ALTER TABLE bookings ADD COLUMN person_id TEXT',
    // When a password-store account was seen to work (passwords.ts); NULL: not yet - the
    // sign-up may never have finished.
    'ALTER TABLE passwords ADD COLUMN confirmed_at INTEGER',
    // The account a sign-up's password is for (accounts.ts): hidden from the store until it works.
    'ALTER TABLE passwords ADD COLUMN account_id TEXT',
    // How an account signs in (signin.ts): password (NULL too), email_code, sso or
    // company_sso, and for SSO whose sign-in it is (google, github, microsoft, okta...).
    // Only a password account has a secret in the vault.
    'ALTER TABLE passwords ADD COLUMN method TEXT',
    'ALTER TABLE passwords ADD COLUMN provider TEXT',
    'ALTER TABLE accounts ADD COLUMN method TEXT',
    'ALTER TABLE accounts ADD COLUMN provider TEXT',
    // A goal is an amount per period (goals.ts); goals from before were all a day.
    "ALTER TABLE agent_goals ADD COLUMN period TEXT NOT NULL DEFAULT 'day'",
    // A person added those themselves: they work.
    'UPDATE passwords SET confirmed_at = created_at WHERE agent_id IS NULL AND confirmed_at IS NULL',
    // Messages to the Engineer from before: whoever wrote them.
    "UPDATE dm SET person_id = json_extract(body, '$.byId') WHERE agent_id = 'fleet' AND kind = 'you' AND person_id IS NULL",
  ])
    try {
      db.exec(sql);
    } catch {
      // already there
    }
  // 18 Nov 2026: Steady became the default (what Chill was) and Chill a level with no schedule
  // (ferocity.ts). Every agent on the old Chill moves to Steady - once, so a later choice of Chill stays.
  if (!db.prepare("SELECT 1 FROM settings WHERE key = 'levels_steady_default'").get())
    db.exec("UPDATE agent_state SET ferocity = 1 WHERE ferocity = 0; INSERT INTO settings (key, value) VALUES ('levels_steady_default', 'true')");
  return db;
}

// Tests start from a clean store - or, given a file, open it again as a restarted agency would.
export function resetDbForTests(path = ':memory:') {
  db?.close();
  db = null;
  return openDb(path);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_state (
  agent_id TEXT PRIMARY KEY,
  ferocity INTEGER NOT NULL DEFAULT 1,          -- the old level (0 Chill .. 4 Apocalyptic). Nobody sets it any more: goals set the pace (goals.ts). Stores from before 18 Nov 2026 keep DEFAULT 0: always set it on insert (DEFAULT_LEVEL).
  state TEXT NOT NULL DEFAULT 'active',         -- active | draining | stopped
  last_scheduled_at INTEGER,                    -- when its schedule last started a run (ms)
  fail_streak INTEGER NOT NULL DEFAULT 0,       -- runs failed in a row, for backoff
  backoff_until INTEGER,
  spend_cap_usd REAL,                           -- per-agent monthly cap (null = none)
  updated_at INTEGER NOT NULL
);

-- An agent's goals (goals.ts): a KPI label and how many per period (per_day holds the
-- amount, whatever the period). 0: no number for it.
CREATE TABLE IF NOT EXISTS agent_goals (
  agent_id TEXT NOT NULL,
  label TEXT NOT NULL,
  per_day INTEGER NOT NULL DEFAULT 0,
  period TEXT NOT NULL DEFAULT 'day',           -- hour | day | week | month | year
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, label)
);

-- The Agency Conductor's numbers for an agent with goals (goals.ts): they hold for a while,
-- and only for the goals they were set for (sig).
CREATE TABLE IF NOT EXISTS agent_pace (
  agent_id TEXT PRIMARY KEY,
  every_ms INTEGER,
  parallel INTEGER,
  per_run INTEGER,
  note TEXT,
  sig TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  trigger TEXT NOT NULL,          -- scheduled | self-booked | apocalyptic | handoff | your message | approval
  task TEXT,                      -- what this run was asked to do (handoff task, your message, booking reason)
  ferocity INTEGER NOT NULL,
  status TEXT NOT NULL,           -- running | succeeded | failed
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  connection TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,                  -- null = unknown price
  acts INTEGER NOT NULL DEFAULT 0, -- output actions counted toward the floor
  floor INTEGER,
  nudges INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS runs_agent ON runs(agent_id, started_at);

CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  tool TEXT NOT NULL,             -- server.tool
  fields TEXT NOT NULL,           -- JSON array of argument NAMES only
  tier TEXT NOT NULL,
  outcome TEXT NOT NULL,          -- ok | failed | queued | refused
  output INTEGER NOT NULL DEFAULT 0, -- how many output acts it counted for
  approval_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS actions_agent ON actions(agent_id, tool, at);

CREATE TABLE IF NOT EXISTS tool_health (
  agent_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  last_ok INTEGER,
  last_fail INTEGER,
  last_error TEXT,
  PRIMARY KEY (agent_id, tool)
);

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  text TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note', -- note | compacted
  from_at INTEGER,                   -- compacted: the span it covers
  to_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memories_agent ON memories(agent_id, created_at);

CREATE TABLE IF NOT EXISTS dm (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,             -- run | you
  run_id TEXT,
  body TEXT NOT NULL,             -- JSON
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS dm_agent ON dm(agent_id, at);

CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  run_id TEXT,
  what TEXT NOT NULL,
  why TEXT NOT NULL,
  evidence TEXT,
  expected_effect TEXT,
  status TEXT NOT NULL DEFAULT 'open', -- open | done | rejected
  answer TEXT,
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  delivered_at INTEGER              -- when the agent was told the answer
);

-- A request's conversation: the agent's ask is the request itself; then the
-- Agency Engineer and the person (docs/requests.md).
CREATE TABLE IF NOT EXISTS request_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  from_who TEXT NOT NULL,           -- engineer | you
  text TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,           -- who owes it
  from_agent TEXT,                  -- who handed it over (null: a person)
  task TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open | done
  result TEXT,
  created_at INTEGER NOT NULL,
  done_at INTEGER,
  delivered_at INTEGER              -- when the delegating agent was told the result
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,               -- JSON, exactly as the agent called it
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | expired | withdrawn (by the agent that proposed it)
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER                -- (+ note: the person's reason; result: what running it returned)
);

-- An agent's own choices for when its approved actions on one tool and account run
-- (action-queue.ts): a pace it set, and a hold after one failed. account '*': every account.
CREATE TABLE IF NOT EXISTS action_pace (
  agent_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  account TEXT NOT NULL,
  every_ms INTEGER,
  until INTEGER,
  why TEXT,
  held_since INTEGER,
  held_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, tool, account)
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  trigger TEXT NOT NULL,            -- self-booked | handoff | your message | approval
  task TEXT,
  due_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bookings_due ON bookings(agent_id, due_at);

-- Each person's own agency MCP address in an organization (agency-mcp.ts):
-- it acts as them. role: as last checked, for the tools it lists.
CREATE TABLE IF NOT EXISTS mcp_people (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- A self-hosted organization's own directory (selfhost.ts): its accounts,
-- sign-in sessions (hashed) and invites. Empty everywhere else.
CREATE TABLE IF NOT EXISTS self_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,               -- owner | admin | member
  pw TEXT NOT NULL,                 -- scrypt$salt$hash
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS self_sessions (
  hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS self_invites (
  code TEXT PRIMARY KEY,
  email TEXT,
  role TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER
);

-- Who did what (access.ts): every change a person made through the app, and
-- what it was about (ids and choices, never keys or what they wrote).
CREATE TABLE IF NOT EXISTS person_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor_id TEXT NOT NULL,           -- local: the host computer's own person
  actor_name TEXT NOT NULL,
  role TEXT NOT NULL,               -- owner | admin | member
  via TEXT NOT NULL,                -- local | token
  route TEXT NOT NULL,              -- e.g. POST /api/runner/approvals/decide
  about TEXT                        -- JSON
);
CREATE INDEX IF NOT EXISTS person_actions_at ON person_actions(at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Every item an event has seen (docs/events.md), so each wakes its agents once.
CREATE TABLE IF NOT EXISTS event_items (
  event_id TEXT NOT NULL,           -- server.event
  item_id TEXT NOT NULL,            -- the service's id for it
  source TEXT NOT NULL,             -- poll | webhook | baseline (seen when first polled: not told)
  summary TEXT NOT NULL,            -- JSON: what the agent was shown
  at INTEGER NOT NULL,
  PRIMARY KEY (event_id, item_id)
);

-- Accounts agents made, or a person added (runner/passwords.ts): which site, which
-- username, in which browser profile. The password itself is in the vault (pw:<id>).
CREATE TABLE IF NOT EXISTS passwords (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,               -- google.com, linkedin.com (no www)
  username TEXT NOT NULL,
  profile INTEGER NOT NULL,         -- the browser profile it's signed in to
  agent_id TEXT,                    -- who made it; NULL: a person added it
  note TEXT,
  created_at INTEGER NOT NULL,
  method TEXT,                      -- how it signs in (signin.ts); NULL: password
  provider TEXT
);

-- The accounts agents owe (runner/accounts.ts): each website account an agent has to
-- have, from the moment it's needed until the app has seen it working or a person
-- cancelled it. state: needed | started | waiting | returned | working | cancelled.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,           -- whose account it is
  site TEXT NOT NULL,
  purpose TEXT NOT NULL,
  state TEXT NOT NULL,
  username TEXT,
  browser INTEGER,
  password_id TEXT,                 -- this try's password (passwords.id), hidden until working
  typed_ok INTEGER,                 -- that password was read back as typed, this try
  typed_host TEXT,                  -- the host it was typed on
  method TEXT,                      -- how it signs in (signin.ts); NULL: password
  provider TEXT,                    -- sso / company_sso: whose sign-in (google, okta...)
  attempts INTEGER NOT NULL DEFAULT 0, -- tries that failed
  last_error TEXT,
  run_id TEXT,                      -- the run signing up now
  request_id INTEGER,               -- the ask its page waits in
  setup_request INTEGER,            -- a new agent's setup item
  next_try_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  working_at INTEGER
);
CREATE INDEX IF NOT EXISTS accounts_agent ON accounts(agent_id, state);

-- Gaps in the app itself (runner/app-gaps.ts): a built-in tool or the runner
-- falling short, found by the Agency Engineer or Doctor. Kept here in full; only
-- the public fields (area, title, failed, fix, tools, fixed_here) leave the computer.
CREATE TABLE IF NOT EXISTS app_gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  area TEXT NOT NULL,
  title TEXT NOT NULL,
  failed TEXT NOT NULL,
  fix TEXT NOT NULL,
  tools TEXT NOT NULL,              -- JSON: the app's own tool ids involved
  fixed_here TEXT,                  -- what was built here to get round it, once it was
  evidence TEXT,                    -- private: run summaries, errors (never sent)
  agents TEXT NOT NULL,             -- JSON: agents it hit (never sent)
  runs TEXT NOT NULL,               -- JSON: run ids (never sent)
  request_id INTEGER,               -- the request it came from, if any
  by_agent TEXT NOT NULL,           -- who filed it: the Engineer or the Doctor
  seen INTEGER NOT NULL DEFAULT 1,
  sent_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

// Small helpers so callers don't repeat prepare().
export const all = <T>(sql: string, ...args: (string | number | null)[]) => openDb().prepare(sql).all(...args) as T[];
export const one = <T>(sql: string, ...args: (string | number | null)[]) => openDb().prepare(sql).get(...args) as T | undefined;
export const run = (sql: string, ...args: (string | number | null)[]) => openDb().prepare(sql).run(...args);

export function getSetting<T>(key: string, fallback: T): T {
  const row = one<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  return row ? (JSON.parse(row.value) as T) : fallback;
}
export const setSetting = (key: string, value: unknown) => {
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  for (const fn of settingWritten) fn(key);
};
// For a setting kept in memory by its owner (integrations/index.ts): told whenever it's written.
const settingWritten = new Set<(key: string) => void>();
export const onSettingWritten = (fn: (key: string) => void) => void settingWritten.add(fn);

// The level a person set for a built-in agent's own action (Settings > Tools):
// its files are rewritten on every start, so the choice is kept here and laid
// over its defaults.
type Levels = Record<string, Record<string, 'T0' | 'T1' | 'T2'>>;
export const builtInLevels = (agentId: string) => getSetting<Levels>('builtin_tool_levels', {})[agentId] ?? {};
export function setBuiltInLevel(agentId: string, tool: string, tier: 'T0' | 'T1' | 'T2') {
  const all = getSetting<Levels>('builtin_tool_levels', {});
  setSetting('builtin_tool_levels', { ...all, [agentId]: { ...(all[agentId] ?? {}), [tool]: tier } });
}
