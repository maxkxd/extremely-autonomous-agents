import { mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { agencyMcpUrl } from './agency-mcp.js';
import { getSetting, setSetting } from './db.js';
import { remoteMcpUrl } from './remote-mcp.js';
import { HOSTED_ORG } from '../hosting.js';

// Where the public MCP package (packages/agency-mcp, docs/mcp-server.md) finds
// this app: a small file in the person's own profile folder, listing their own
// agency's address and, for each organization they're in, the address that
// acts as them (remote-mcp.ts: carried by the app, through the relay for one
// hosted elsewhere). The same addresses Settings > Connectors already gives
// out, so it opens nothing new. Rewritten on start, when the app's
// organizations change (setDirectoryOrgs) and when an address is replaced.

export type DirectoryOrg = { id: string; name: string; role: string };
// router: the one address with every agency behind it (mcp-router.ts); the package
// passes everything there when it's given, so it asks which agency the same way.
export type Directory = { v: 1; app: string; updated: string; router?: string; agencies: { id: string; name: string; role: string; url: string }[] };

let router: string | null = null;
export const setDirectoryRouter = (url: string) => {
  router = url;
};

const ORGS_KEY = 'mcp_directory_orgs';
const APP = 'Extremely Autonomous Agents';

// The same place on every computer of the kind, so the package needs no settings.
export function directoryPath(): string | null {
  if (process.env.EAA_MCP_DISCOVERY) return process.env.EAA_MCP_DISCOVERY;
  // Tests never write the real one; an organization's own agency process isn't the person's app.
  if (process.env.NODE_TEST_CONTEXT || HOSTED_ORG) return null;
  const home = homedir();
  const base =
    process.platform === 'win32'
      ? (process.env.APPDATA ?? join(home, 'AppData', 'Roaming'))
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support')
        : (process.env.XDG_CONFIG_HOME ?? join(home, '.config'));
  return join(base, APP, 'agency-mcp.json');
}

export function mcpDirectory(now = Date.now()): Directory {
  const orgs = getSetting<DirectoryOrg[]>(ORGS_KEY, []);
  return {
    v: 1,
    app: APP,
    updated: new Date(now).toISOString(),
    ...(router ? { router } : {}),
    agencies: [{ id: 'personal', name: 'Your agency', role: 'owner', url: agencyMcpUrl() }, ...orgs.map(o => ({ id: o.id, name: o.name, role: o.role, url: remoteMcpUrl(o.id) }))],
  };
}

export async function writeMcpDirectory() {
  const file = directoryPath();
  if (!file) return;
  try {
    await mkdir(dirname(file), { recursive: true });
    // Whole or not at all: the package may read it at any moment.
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(mcpDirectory(), null, 2), { mode: 0o600 });
    await rename(tmp, file);
  } catch (e) {
    console.error("Couldn't write the AI assistant directory:", (e as Error).message);
  }
}

// The organizations the app shows (it knows them from sign-in; this server doesn't).
//
// More than one copy of the app's page can be open on this computer: the
// desktop app's window, and the same page opened in a browser at this
// server's address, which isn't signed in there. Each says which organizations
// it's in (and says again every couple of minutes), and the directory lists
// every one any copy said in the last 10 minutes. So a copy that isn't signed
// in can't hide the organizations another one is in: it used to replace the
// whole list, and the desktop app, seeing nothing of its own change, never said
// it again. A copy signing out says none, which takes away only its own.
// The list from before the server started counts as one more copy, said at
// the start: so whichever copy speaks first after a restart, the desktop
// window's organizations don't blink out before it has spoken.
const SAID_FOR_MS = 10 * 60_000;
const said = new Map<string, { orgs: DirectoryOrg[]; at: number }>();
let startedAt = Date.now();
let seeded = false;
export const forgetDirectoryCopies = (now = Date.now()) => {
  // tests: as if the server had just started
  said.clear();
  seeded = false;
  startedAt = now;
};

export async function setDirectoryOrgs(orgs: unknown, copy: unknown = 'app', now = Date.now()) {
  if (!seeded) {
    seeded = true;
    said.set(' before start', { orgs: getSetting<DirectoryOrg[]>(ORGS_KEY, []), at: startedAt });
  }
  const clean = (Array.isArray(orgs) ? orgs : [])
    .filter((o): o is DirectoryOrg => !!o && typeof o.id === 'string' && !!o.id.trim())
    .slice(0, 50)
    .map(o => ({ id: o.id.slice(0, 100), name: String(o.name ?? o.id).slice(0, 200), role: ['owner', 'admin', 'member'].includes(String(o.role)) ? String(o.role) : 'member' }));
  const key = (typeof copy === 'string' && copy.trim() ? copy : 'app').slice(0, 100);
  said.delete(key); // the latest last, so it's the one kept when copies disagree on a name or role
  said.set(key, { orgs: clean, at: now });
  for (const [k, v] of said) if (now - v.at > SAID_FOR_MS) said.delete(k);
  while (said.size > 20) said.delete(said.keys().next().value!);
  const byId = new Map<string, DirectoryOrg>();
  for (const { orgs: list } of said.values()) for (const o of list) byId.set(o.id, o);
  // In a steady order, so copies taking turns don't rewrite the file each time.
  const listed = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  if (JSON.stringify(listed) !== JSON.stringify(getSetting<DirectoryOrg[]>(ORGS_KEY, []))) {
    setSetting(ORGS_KEY, listed);
    await writeMcpDirectory();
  }
  return { agencies: listed.length + 1 };
}
