import '../test-data-dir.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { asActor, authorize, AccessError, type Actor } from '../access.js';
import { remove, save, type AgentFiles } from '../files.js';
import { onboardedNow, runnerRoutes } from './api.js';
import { getSetting, resetDbForTests, run as exec } from './db.js';

// The first-run screen (apps/desktop/src/Onboarding.tsx) asks the agency whether it's
// past it, so a window that lost its storage doesn't show it over an agency in use.

const local: Actor = { id: 'local', name: 'Sam Rivera', role: 'owner', via: 'local' };
const owner: Actor = { id: 'user_sam', name: 'Sam Rivera', role: 'owner', via: 'token' };
const call = (route: string) => asActor(local, () => runnerRoutes[route]({} as never, new URLSearchParams(), async <T>() => ({}) as T)) as Promise<{ onboarded: boolean }>;

const agent = (id: string): AgentFiles => ({ id, name: id, department: 'ops', charter: '', tools: '', kpi: '', models: [] });

beforeEach(() => resetDbForTests());

test('a new agency is not past it', async () => {
  assert.equal(await onboardedNow(), false);
  assert.deepEqual(await call('GET /api/settings/onboarded'), { onboarded: false });
  // Asking changes nothing.
  assert.equal(getSetting('onboarded', null), null);
});

test('Next or Skip: past it from then on', async () => {
  assert.deepEqual(await call('POST /api/settings/onboarded'), { onboarded: true });
  assert.deepEqual(await call('GET /api/settings/onboarded'), { onboarded: true });
});

test('built-in agents and helpers alone do not count', async () => {
  const files = [agent('zz-onb-builtin'), agent('zz-onb-service')];
  await save(files[0], { name: 'Built In', department: 'ops', output: [], status: 'ready', builtIn: true });
  await save(files[1], { name: 'Helper', department: 'ops', output: [], status: 'ready', service: true });
  try {
    assert.equal(await onboardedNow(), false);
  } finally {
    for (const f of files) await remove(f.id);
  }
});

test('an agency with an agent of its own is past it, and stays so once the agent is gone', async () => {
  const files = agent('zz-onb-mine');
  await save(files, { name: 'Northside Outreach', department: 'sales', output: [], status: 'ready', owner: 'Sam Rivera' });
  try {
    assert.equal(await onboardedNow(), true);
  } finally {
    await remove(files.id);
  }
  assert.equal(await onboardedNow(), true, 'remembered');
});

test('an agency that has run anything is past it', async () => {
  exec("INSERT INTO runs (id, agent_id, trigger, ferocity, status, started_at) VALUES ('r1', 'fleet', 'scheduled', 1, 'succeeded', 0)");
  assert.equal(await onboardedNow(), true);
});

test('only this computer marks it; anyone may ask', () => {
  const status = (a: Actor, m: string) => {
    try {
      authorize(a, m, '/api/settings/onboarded');
      return 200;
    } catch (e) {
      return e instanceof AccessError ? e.status : 500;
    }
  };
  assert.equal(status(local, 'POST'), 200);
  assert.equal(status(owner, 'POST'), 403);
  assert.equal(status(local, 'GET'), 200);
});
