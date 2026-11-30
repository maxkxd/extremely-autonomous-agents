import '../test-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addManagedProfile, linkReady } from './browser-link.js';
import { __personOpenedForTest, __setIdleCloseForTest, closeIdleProfile, profileIdle } from './browser.js';

const sh = (runs = 0, opening = 0) => ({ n: 0, cdp: null as never, runs: new Set(Array.from({ length: runs }, (_, i) => `r${i}`)), opening, adopted: Promise.resolve() });

test('only an agents\' profile with nothing going on counts as idle', async () => {
  await linkReady();
  await addManagedProfile({ n: 71, dir: 'idle-71', name: "Agents' profile 71", kind: 'chrome' });
  assert.equal(profileIdle(71, sh(), new Set(), false), true);
  assert.equal(profileIdle(71, sh(1), new Set(), false), false, 'a run is using it');
  assert.equal(profileIdle(71, sh(0, 1), new Set(), false), false, 'a tab is being opened');
  assert.equal(profileIdle(71, sh(), new Set(['t:5']), false), false, 'an agent tab or a kept page');
  assert.equal(profileIdle(71, sh(), new Set(), true), false, 'a tab is in the person\'s hands');
  assert.equal(profileIdle(72, sh(), new Set(), false), false, "a person's own browser is never closed");
});

test('an idle agents\' profile is closed once it has stayed idle long enough', async () => {
  await linkReady();
  await addManagedProfile({ n: 73, dir: 'idle-73', name: "Agents' profile 73", kind: 'chrome' });
  __setIdleCloseForTest(30 * 60_000);
  const closed: number[] = [];
  const close = async (n: number) => (closed.push(n), true);
  const t0 = 1_000_000;
  assert.equal(await closeIdleProfile(73, sh(), t0, close), false, 'first seen idle: the clock starts');
  assert.equal(await closeIdleProfile(73, sh(), t0 + 20 * 60_000, close), false);
  // Busy again: the clock starts over.
  assert.equal(await closeIdleProfile(73, sh(1), t0 + 25 * 60_000, close), false);
  assert.equal(await closeIdleProfile(73, sh(), t0 + 26 * 60_000, close), false);
  assert.equal(await closeIdleProfile(73, sh(), t0 + 50 * 60_000, close), false, 'only 24 min since it was last busy');
  assert.equal(await closeIdleProfile(73, sh(), t0 + 57 * 60_000, close), true);
  assert.deepEqual(closed, [73]);
});

test("a page opened in it for a person (a sign-in button) keeps it open: they may be signing in there", async () => {
  await linkReady();
  await addManagedProfile({ n: 74, dir: 'idle-74', name: "Agents' profile 74", kind: 'chrome' });
  __setIdleCloseForTest(30 * 60_000);
  const closed: number[] = [];
  const close = async (n: number) => (closed.push(n), true);
  const t0 = 5_000_000;
  assert.equal(await closeIdleProfile(74, sh(), t0, close), false);
  __personOpenedForTest(74, t0 + 25 * 60_000); // the person pressed a sign-in button
  assert.equal(await closeIdleProfile(74, sh(), t0 + 31 * 60_000, close), false, 'not closed under them');
  assert.equal(await closeIdleProfile(74, sh(), t0 + 56 * 60_000, close), false, 'its idle clock started again');
  assert.equal(await closeIdleProfile(74, sh(), t0 + 87 * 60_000, close), true, 'idle for the whole time since');
  assert.deepEqual(closed, [74]);
});
