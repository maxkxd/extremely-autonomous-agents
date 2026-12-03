import '../test-data-dir.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { resetDbForTests } from './db.js';
import { forgetDirectoryCopies, mcpDirectory, setDirectoryOrgs } from './mcp-directory.js';

// The AI assistant's directory lists every organization any open copy of the
// app's page says you're in: the desktop window, and the same page opened in a
// browser that isn't signed in.

const northside = { id: 'org-northside', name: 'Northside Bikes', role: 'owner' };
const harbour = { id: 'org-harbour', name: 'Harbour Cafe', role: 'member' };
const ids = () => mcpDirectory().agencies.map(a => a.id);

beforeEach(() => {
  resetDbForTests();
  forgetDirectoryCopies(0);
});

test('a browser tab that isn’t signed in doesn’t hide the desktop window’s organizations', async () => {
  await setDirectoryOrgs([northside], 'desktop', 1_000);
  await setDirectoryOrgs([], 'browser-tab', 2_000);
  assert.deepEqual(ids(), ['personal', 'org-northside']);
});

test('without a copy name (an older app page) it still only adds', async () => {
  await setDirectoryOrgs([northside], 'desktop', 1_000);
  await setDirectoryOrgs([], undefined, 2_000);
  assert.deepEqual(ids(), ['personal', 'org-northside']);
});

test('every copy’s organizations are listed, once each', async () => {
  await setDirectoryOrgs([northside], 'desktop', 1_000);
  await setDirectoryOrgs([harbour, { ...northside, role: 'admin' }], 'browser-tab', 2_000);
  assert.deepEqual(ids(), ['personal', 'org-harbour', 'org-northside']);
  assert.equal(mcpDirectory().agencies.find(a => a.id === 'org-northside')?.role, 'admin', 'the latest copy’s role');
});

test('signing out takes away that copy’s organizations', async () => {
  await setDirectoryOrgs([northside], 'desktop', 1_000);
  await setDirectoryOrgs([], 'desktop', 2_000);
  assert.deepEqual(ids(), ['personal']);
});

test('leaving an organization drops it', async () => {
  await setDirectoryOrgs([northside, harbour], 'desktop', 1_000);
  await setDirectoryOrgs([northside], 'desktop', 2_000);
  assert.deepEqual(ids(), ['personal', 'org-northside']);
});

test('a closed copy stops counting after 10 minutes', async () => {
  await setDirectoryOrgs([harbour], 'browser-tab', 0);
  await setDirectoryOrgs([northside], 'desktop', 5 * 60_000);
  assert.deepEqual(ids(), ['personal', 'org-harbour', 'org-northside']);
  await setDirectoryOrgs([northside], 'desktop', 11 * 60_000);
  assert.deepEqual(ids(), ['personal', 'org-northside']);
});

test('after a restart the list from before stands until the copies have had time to speak', async () => {
  await setDirectoryOrgs([northside], 'desktop', 1_000);
  forgetDirectoryCopies(60_000); // the server restarted
  assert.deepEqual(ids(), ['personal', 'org-northside']);
  await setDirectoryOrgs([], 'browser-tab', 61_000);
  assert.deepEqual(ids(), ['personal', 'org-northside'], 'a tab speaking first after the restart hides nothing');
  await setDirectoryOrgs([northside], 'desktop', 62_000);
  await setDirectoryOrgs([], 'browser-tab', 60_000 + 11 * 60_000);
  assert.deepEqual(ids(), ['personal'], 'the desktop window went quiet over 10 minutes ago');
});
