import '../test-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FLEET_ENGINEER } from './agent.js';
import { all, resetDbForTests, run as exec } from './db.js';
import { wakeForLeftRequests } from './engineer.js';

const HOUR = 3_600_000;
function request(stage: string, at: number, said?: number) {
  exec('INSERT INTO requests (agent_id, what, why, created_at, stage, status) VALUES (?, ?, ?, ?, ?, ?)', 'zz-agent', `zz need ${stage}`, 'why', at, stage, 'open');
  const id = all<{ id: number }>('SELECT MAX(id) AS id FROM requests')[0].id;
  if (said != null) exec("INSERT INTO request_messages (request_id, from_who, text, at) VALUES (?, 'you', 'yes', ?)", id, said);
  return id;
}

test("requests left at the Engineer's stage wake it once, all together; busy, fresh or the person's are left", () => {
  resetDbForTests();
  const now = Date.now();
  const left = request('engineer', now - 72 * HOUR, now - 70 * HOUR); // a "yes" three days old
  const fresh = request('engineer', now - 72 * HOUR, now - 5 * 60_000); // replied five minutes ago
  const booked = request('engineer', now - 5 * HOUR);
  const theirs = request('waiting_you', now - 5 * HOUR);
  exec('INSERT INTO bookings (agent_id, trigger, task, due_at, created_at) VALUES (?, ?, ?, ?, ?)', FLEET_ENGINEER, 'request reply', `Max replied on request #${booked}: "ok"`, now, now);
  const woken: string[] = [];
  const book = (_a: string, _t: 'request', task: string) => void woken.push(task);

  assert.deepEqual(wakeForLeftRequests(book, now), [left]);
  assert.equal(woken.length, 1);
  assert.match(woken[0], new RegExp(`Request #${left} from`));
  assert.doesNotMatch(woken[0], new RegExp(`#(${fresh}|${booked}|${theirs}) from`));
  // Not again straight away: once every few hours at most.
  assert.deepEqual(wakeForLeftRequests(book, now + 20 * 60_000), []);
  assert.deepEqual(wakeForLeftRequests(book, now + 7 * HOUR), [left, fresh]);
});
