import '../test-data-dir.js';
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { resetDbForTests, run as exec } from './db.js';
import { dueTasksHurry, parseDue } from './task-due.js';

// Deadlines on tasks (task-due.ts): an agent with tasks due soon runs again as each run
// ends, only while it's finishing them, and back to its usual pace once they're done.
// Test persona: Northside Bikes' tool tester, handed 14 tools to test by tomorrow.

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 25, 9);
before(() => resetDbForTests());

test('a due date is read as given: a date (end of that day), a time, or in hours or days', () => {
  assert.equal(parseDue(undefined), null);
  assert.equal(parseDue('in 6 hours', NOW), NOW + 6 * H);
  assert.equal(parseDue('2 days', NOW), NOW + 48 * H);
  assert.equal(new Date(parseDue('2026-12-01')!).getHours(), 23);
  assert.throws(() => parseDue('sometime soon'), /isn't a date/);
});

test('runs from before a task was given do not count against it', () => {
  exec("INSERT INTO runs (id, agent_id, trigger, ferocity, started_at, ended_at, status) VALUES ('old1', 'busy', 'scheduled', 1, ?, ?, 'succeeded'), ('old2', 'busy', 'scheduled', 1, ?, ?, 'succeeded'), ('old3', 'busy', 'scheduled', 1, ?, ?, 'succeeded')", NOW - 4 * H, NOW - 4 * H + 1, NOW - 3 * H, NOW - 3 * H + 1, NOW - 2 * H, NOW - 2 * H + 1);
  exec("INSERT INTO tasks (agent_id, from_agent, task, created_at, due_at) VALUES ('busy', NULL, 'Due in 6 hours', ?, ?)", NOW - H, NOW + 6 * H);
  assert.equal(dueTasksHurry('busy', NOW), true, 'three earlier runs, but none since the task came: it hurries');
});

test('tasks due soon hurry the agent, but not ones far off, done ones, or ones it gets nowhere with', () => {
  const add = (due: number | null, status = 'open') => exec('INSERT INTO tasks (agent_id, from_agent, task, created_at, due_at, status) VALUES (?, ?, ?, ?, ?, ?)', 'tester', 'researcher', 'Test a tool', NOW - 5 * H, due, status);
  add(null);
  add(NOW + 5 * 24 * H);
  assert.equal(dueTasksHurry('tester', NOW), false, 'no deadline, or a far one: its usual pace');
  add(NOW + 20 * H);
  assert.equal(dueTasksHurry('tester', NOW), true, 'due tomorrow: hurry');
  // Three runs in a row finished none of them: the hurry stops (it may not be able to).
  for (let i = 3; i >= 1; i--) exec("INSERT INTO runs (id, agent_id, trigger, ferocity, started_at, ended_at, status) VALUES (?, 'tester', 'scheduled', 1, ?, ?, 'succeeded')", `r${i}`, NOW - i * H, NOW - i * H + 600_000);
  assert.equal(dueTasksHurry('tester', NOW), false, 'getting nowhere: back to its pace');
  // One done in those runs: it's getting through them, so it keeps going.
  add(NOW + 20 * H, 'done');
  exec("UPDATE tasks SET done_at = ? WHERE status = 'done'", NOW - H);
  assert.equal(dueTasksHurry('tester', NOW), true);
  // All done: its usual pace again.
  exec("UPDATE tasks SET status = 'done' WHERE agent_id = 'tester'");
  assert.equal(dueTasksHurry('tester', NOW), false);
});
