import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { platform } from 'node:os';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { LOGO, PAGE_CSS, letters } from '../signin-page.js';
import { getSecret, setSecret } from '../vault.js';
import type { CdpConn } from './cdp.js';

// The link between this agency and the EXTREMELY extension in the person's own
// Chrome or Edge (docs/browser-extension.md). Each paired browser profile keeps one
// WebSocket open to /api/browser-link; over it the extension plays a DevTools
// browser, so the agents' tools (browser.ts) drive it through an ordinary CdpConn.
//
// Pairing hands the extension a token. Only its sha256 is kept, in the vault, so a
// copy of the vault can't be replayed as a browser. Tokens and pairing codes are
// never logged.
//
// Some browsers are the app's own: agents' profiles (agent-profiles.ts), browser
// profile folders the app opens itself with the extension loaded. Their number is
// theirs before they're paired (managed, with an empty tokenHash until then), and a
// pairing code can be made for that number, so the profile pairs into its own place.

const PATH = '/api/browser-link';
const VAULT_ID = 'browser-link';
const PROTOCOL = 1;
// A call the extension never answers fails after this, like a DevTools browser's (cdp.ts).
const SEND_TIMEOUT_MS = 60_000;
// The extension pings every 20 s; a connection silent for this long is a laptop that
// slept or a network that dropped without a close, so it's ended instead of trusted.
const SILENT_MS = 70_000;
// EAA.downloadFile sends up to 50 MB as base64.
const MAX_FRAME = 80 * 1024 * 1024;
// No 0/O, 1/I/L: the person may type the code from one screen into another.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const MAX_OPEN_CODES = 20;

// Changeable by tests only (browser-link.test.ts).
let firstFrameMs = 10_000;
let codeTtlMs = 10 * 60_000;
export const _testing = {
  setFirstFrameMs: (ms: number) => void (firstFrameMs = ms),
  setCodeTtlMs: (ms: number) => void (codeTtlMs = ms),
  setOpener: (fn: (url: string) => void) => void (opener = fn),
  // A connection dropping with no goodbye (a network that went away).
  drop: (n: number) => void live.get(n)?.ws.terminate(),
};

// paired: when it was last paired, so the app can tell a browser that paired again
// (same number) from one that was there all along.
export type LinkedBrowser = { n: number; name: string; kind: 'chrome' | 'edge'; online: boolean; since?: number; lastSeen?: number; version?: string; managed: boolean; paired: number };

type Kind = LinkedBrowser['kind'];
// managed: an agents' profile, its folder dir (a name under browser-profiles, so the
// data folder can move). tokenHash '' means not paired yet, or its pairing was removed.
type Stored = { n: number; name: string; kind: Kind; version?: string; tokenHash: string; created: number; paired?: number; lastSeen?: number; managed?: true; dir?: string };
type Store = { v: 1; browsers: Stored[] };

const log = (...a: unknown[]) => console.log('[browser-link]', ...a);
const logError = (...a: unknown[]) => console.error('[browser-link]', ...a);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// --- The paired browsers, kept in the vault ---------------------------------------------

// Read once and held here: listBrowsers() is called on every page poll, and the vault
// is a file. Every change is written back through one chain, so two changes in the
// same moment can't overwrite each other.
let store: Store = { v: 1, browsers: [] };
let loaded = false;
const ready: Promise<void> = getSecret<Store>(VAULT_ID)
  .then(s => {
    if (!s || !Array.isArray(s.browsers)) return;
    const saved = s.browsers.filter(b => Number.isInteger(b?.n) && typeof b.tokenHash === 'string');
    // An agents' profile numbered while this was being read is kept, unless its number was taken.
    store = { v: 1, browsers: [...saved, ...store.browsers.filter(b => !saved.some(x => x.n === b.n))] };
  })
  .catch(e => logError('could not read the paired browsers; none until one pairs again:', errText(e)))
  .finally(() => void (loaded = true));
// The list is read from the vault: until then nothing can be numbered safely.
export const linkReady = () => ready;
export const linkLoaded = () => loaded;

let writes: Promise<void> = Promise.resolve();
function persist(): Promise<void> {
  const run = writes.then(() => setSecret(VAULT_ID, store));
  writes = run.catch(e => logError('could not save the paired browsers:', errText(e)));
  return run;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// The browser this token belongs to. Every stored hash is compared in full, in
// constant time, so the answer's timing doesn't say how close a guess was.
function browserForToken(token: unknown): Stored | null {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const got = Buffer.from(sha256(token), 'hex');
  let found: Stored | null = null;
  for (const b of store.browsers) {
    if (!b.tokenHash) continue; // an agents' profile that isn't paired
    const want = Buffer.from(b.tokenHash, 'hex');
    if (want.length === got.length && timingSafeEqual(want, got)) found = b;
  }
  return found;
}

// --- Pairing codes (memory only: one use, short-lived) ----------------------------------

// browser: the agents' profile this code pairs into (its own number), if it's for one.
const codes = new Map<string, { until: number; browser?: number }>();

function pruneCodes(now = Date.now()) {
  for (const [c, { until }] of codes) if (until <= now) codes.delete(c);
}

const normalizeCode = (c: unknown) => {
  const s = typeof c === 'string' ? c.toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : '';
};

// Wrong codes since the last one was made. The link is reachable from the network
// (the local agency listens on every interface, a hosted one on the internet), and a
// guessed code would pair a fake "browser" that agents then type store passwords
// into. So a run of wrong guesses spends every open code: a guesser gets at most this
// many tries per Connect a browser, and the person just presses it again.
const MAX_WRONG_CODES = 10;
let wrongCodes = 0;

// One use: taking it deletes it, whether or not the pairing then works.
function takeCode(raw: unknown): { got: 'ok' | 'expired' | 'unknown'; browser?: number } {
  const code = normalizeCode(raw);
  const c = code ? codes.get(code) : undefined;
  if (c === undefined) {
    if (++wrongCodes >= MAX_WRONG_CODES && codes.size) {
      logError(`${wrongCodes} wrong pairing codes: every open code is cancelled`);
      codes.clear();
    }
    return { got: 'unknown' };
  }
  codes.delete(code);
  return c.until > Date.now() ? { got: 'ok', browser: c.browser } : { got: 'expired' };
}

const linkPort = () => Number(process.env.PORT ?? 5175);

// An http(s) address, as the WebSocket address of this endpoint on the same host.
function wsAddress(base: string): string {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new Error("That isn't a web address.");
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new Error("That isn't a web address.");
  const scheme = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss:' : 'ws:';
  return `${scheme}//${u.host}${u.pathname.replace(/\/+$/, '')}${PATH}`;
}

// A new one-time code, and where the extension should take it (contract: Pairing).
//   base     the address the app reached this agency at (a hosted one)
//   browser  an agents' profile's number: the code pairs that profile into it
//   local    the extension is on this computer (an agents' profile): the loopback address
export type PairOptions = { base?: string; browser?: number; local?: boolean };
export function pairCode(opts: string | PairOptions = {}): { code: string; url: string; link: string } {
  const o: PairOptions = typeof opts === 'string' ? { base: opts } : opts;
  if (o.browser != null && !store.browsers.some(b => b.n === o.browser && b.managed)) throw new Error(`Browser ${o.browser} isn't one of the agents' profiles.`);
  const base = o.base;
  pruneCodes();
  if (codes.size >= MAX_OPEN_CODES) {
    // Oldest first: Map keeps insertion order.
    const oldest = codes.keys().next().value;
    if (oldest) codes.delete(oldest);
  }
  let code = '';
  do {
    let s = '';
    for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    code = `${s.slice(0, 4)}-${s.slice(4)}`;
  } while (codes.has(code));
  codes.set(code, { until: Date.now() + codeTtlMs, ...(o.browser != null ? { browser: o.browser } : {}) });
  wrongCodes = 0;
  // Hosted on a server: its public address (Railway names it for us), so the person's
  // browser reaches it over wss from their own computer.
  const railway = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  const pub = process.env.EAA_PUBLIC_URL?.trim() || (railway ? `https://${railway}` : '');
  const url = o.local ? `ws://127.0.0.1:${linkPort()}${PATH}` : pub ? wsAddress(pub) : base ? wsAddress(base) : `ws://127.0.0.1:${linkPort()}${PATH}`;
  const n = process.env.EAA_ORG_NAME?.trim() || 'EXTREMELY';
  const link = 'eaa1:' + Buffer.from(JSON.stringify({ u: url, c: code, n })).toString('base64url');
  log(`pairing code made for ${url}${o.browser != null ? ` (agents' profile ${o.browser})` : ''} (${codes.size} open)`);
  return { code, url, link };
}

// --- The relay: one CdpConn per online browser -------------------------------------------

type Listener = (params: any, sessionId?: string) => void;

export class ExtensionCdp implements CdpConn {
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<Listener>>();
  private closers = new Set<() => void>();
  closed = false;

  constructor(private ws: WebSocket) {}

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeout = SEND_TIMEOUT_MS): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The browser went offline.'));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`The browser didn't answer ${method} in ${Math.round(timeout / 1000)} s.`));
      }, timeout);
      timer.unref?.();
      this.pending.set(id, {
        resolve: v => (clearTimeout(timer), resolve(v)),
        reject: e => (clearTimeout(timer), reject(e)),
      });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }), err => {
        if (err) this.settle(id, undefined, new Error(`The browser couldn't be sent ${method}: ${err.message}`));
      });
    });
  }

  on(method: string, fn: Listener): () => void {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method)!.add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  onClose(fn: () => void) {
    if (this.closed) queueMicrotask(fn);
    else this.closers.add(fn);
  }

  close() {
    this.ws.close(1000);
  }

  // A frame from the extension after hello: a command's answer or an event.
  handle(msg: Record<string, unknown>) {
    if (typeof msg.id === 'number') {
      const e = msg.error as { message?: unknown; data?: unknown } | undefined;
      if (e) this.settle(msg.id, undefined, new Error(`${typeof e.message === 'string' ? e.message : 'The browser refused that.'}${e.data ? ` ${String(e.data)}` : ''}`));
      else this.settle(msg.id, msg.result ?? {});
      return;
    }
    if (typeof msg.method === 'string') {
      for (const fn of this.listeners.get(msg.method) ?? []) {
        try {
          fn(msg.params ?? {}, typeof msg.sessionId === 'string' ? msg.sessionId : undefined);
        } catch (err) {
          logError(`a listener for ${msg.method} failed:`, errText(err));
        }
      }
    }
  }

  private settle(id: number, result: unknown, error?: Error) {
    const p = this.pending.get(id);
    if (!p) return; // answered after its timeout: already reported to its caller
    this.pending.delete(id);
    if (error) p.reject(error);
    else p.resolve(result);
  }

  // The socket closed: every waiting call fails now rather than at its timeout.
  shut() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(new Error('The browser went offline.'));
    this.pending.clear();
    for (const fn of this.closers) {
      try {
        fn();
      } catch (err) {
        logError('a close listener failed:', errText(err));
      }
    }
    this.closers.clear();
  }
}

type Live = { ws: WebSocket; conn: ExtensionCdp; since: number };
const live = new Map<number, Live>();
const lastSeen = new Map<number, number>();
const onlineFns = new Set<(n: number, conn: CdpConn) => void>();
const offlineFns = new Set<(n: number) => void>();

function fire<A extends unknown[]>(fns: Set<(...a: A) => void>, ...args: A) {
  for (const fn of fns) {
    try {
      fn(...args);
    } catch (err) {
      logError('a browser online/offline listener failed:', errText(err));
    }
  }
}

export function listBrowsers(): LinkedBrowser[] {
  return [...store.browsers]
    .sort((a, b) => a.n - b.n)
    .map(b => {
      const l = live.get(b.n);
      const seen = lastSeen.get(b.n) ?? b.lastSeen;
      return { n: b.n, name: b.name, kind: b.kind, online: !!l, ...(l ? { since: l.since } : {}), ...(seen ? { lastSeen: seen } : {}), ...(b.version ? { version: b.version } : {}), managed: !!b.managed, paired: b.paired ?? b.created };
    });
}

// --- Agents' profiles (agent-profiles.ts): numbers the app keeps for its own profiles ----

export type ManagedProfile = { n: number; name: string; dir: string; paired: boolean; kind: Kind };
export const managedProfiles = (): ManagedProfile[] =>
  store.browsers
    .filter(b => b.managed && b.dir)
    .sort((a, b) => a.n - b.n)
    .map(b => ({ n: b.n, name: b.name, dir: b.dir!, paired: !!b.tokenHash, kind: b.kind }));
export const managedProfile = (n: number) => managedProfiles().find(m => m.n === n) ?? null;

// Who has number n, if anyone: for numbering a profile folder found on disk.
export function numberHolder(n: number): { managed: boolean; created: number } | null {
  const b = store.browsers.find(x => x.n === n);
  return b ? { managed: !!b.managed, created: b.created } : null;
}
export const takenNumbers = () => new Set(store.browsers.map(b => b.n));

// Numbers a person's browser must not get: profile folders on disk the app hasn't
// numbered yet (each gets its own folder's number, which is the password store's too).
let reservedNumbers: () => Iterable<number> = () => [];
export const setReservedNumbers = (fn: () => Iterable<number>) => void (reservedNumbers = fn);

// Number n, kept for the agents' profile in folder dir (unpaired until it opens).
// Taken at once in memory; the promise is the vault's write.
export function addManagedProfile(p: { n: number; dir: string; name: string; kind: Kind }): Promise<void> {
  if (store.browsers.some(b => b.n === p.n)) throw new Error(`Browser number ${p.n} is taken.`);
  store.browsers.push({ n: p.n, name: p.name, kind: p.kind, tokenHash: '', created: Date.now(), managed: true, dir: p.dir });
  log(`browser ${p.n} kept for an agents' profile`);
  return persist();
}

export function browserConn(n: number): CdpConn | null {
  const l = live.get(n);
  return l && !l.conn.closed ? l.conn : null;
}

export function onBrowserOnline(fn: (n: number, conn: CdpConn) => void): () => void {
  onlineFns.add(fn);
  return () => onlineFns.delete(fn);
}

export function onBrowserOffline(fn: (n: number) => void): () => void {
  offlineFns.add(fn);
  return () => offlineFns.delete(fn);
}

export function renameBrowser(n: number, name: string): void {
  const b = store.browsers.find(x => x.n === n);
  if (!b) throw new Error('That browser isn\'t paired.');
  const clean = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!clean) throw new Error('A name, please.');
  b.name = clean;
  log(`browser ${n} renamed`);
  void persist().catch(() => {}); // persist() logs its own failure
}

// Revoked at once in memory, so the token stops working even before the vault is written.
// An agents' profile keeps its number (its folder and its accounts are still there):
// only its pairing goes, and it pairs again the next time the app opens it.
export function removeBrowser(n: number): void {
  const mine = store.browsers.find(b => b.n === n && b.managed);
  if (mine) {
    mine.tokenHash = '';
    log(`browser ${n}'s pairing removed (an agents' profile: it pairs again when it opens)`);
    const l = live.get(n);
    if (l) refuse(l.ws, 'This browser was removed from EXTREMELY. Pair it again to use it.');
    void persist().catch(() => {});
    return;
  }
  const before = store.browsers.length;
  store.browsers = store.browsers.filter(b => b.n !== n);
  if (store.browsers.length === before) throw new Error('That browser isn\'t paired.');
  lastSeen.delete(n);
  log(`browser ${n} removed`);
  const l = live.get(n);
  if (l) refuse(l.ws, 'This browser was removed from EXTREMELY. Pair it again to use it.');
  void persist().catch(() => {});
}

// The extension's store listings (both submitted 2026-11-16). The env vars override either.
const CHROME_LISTING = 'https://chromewebstore.google.com/detail/akdfgnfhkbamelmmhlfkgebomokcdmim';
const EDGE_LISTING = 'https://microsoftedge.microsoft.com/addons/detail/lpnecgpodgaabojgddcjhchajceboild';
export const storeLinks = (): { chrome?: string; edge?: string } => ({
  chrome: process.env.EAA_STORE_CHROME || CHROME_LISTING,
  edge: process.env.EAA_STORE_EDGE || EDGE_LISTING,
});

// --- The WebSocket endpoint ---------------------------------------------------------------

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });

function refuse(ws: WebSocket, error: string) {
  try {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'error', error }));
  } catch (e) {
    logError('could not send the refusal:', errText(e));
  }
  ws.close(1008);
}

// True when this upgrade was for the link (answered or refused here); false leaves it
// to the caller.
export function handleBrowserLinkUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (path !== PATH) return false;
  // A web page can open a WebSocket to any address, the person's loopback included;
  // only the extension's own origin (or none, outside a browser) may talk to this.
  const origin = req.headers.origin;
  if (origin && !origin.startsWith('chrome-extension://')) {
    logError('refused a connection from a web page origin');
    socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    return true;
  }
  wss.handleUpgrade(req, socket, head, ws => accept(ws));
  return true;
}

function parse(data: RawData): Record<string, unknown> | null {
  try {
    const v = JSON.parse(Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const kindOf = (v: unknown): Kind => (v === 'edge' ? 'edge' : 'chrome');
const versionOf = (v: unknown) => (typeof v === 'string' ? v.slice(0, 40) : undefined);

function accept(ws: WebSocket) {
  let n: number | null = null; // set once hello or pair succeeds
  let conn: ExtensionCdp | null = null;
  let busy = false; // a pair or hello in progress: later frames wait for it
  let lastFrame = Date.now();

  const deadline = setTimeout(() => {
    if (n == null) {
      logError('closed a connection that sent no hello or pair in time');
      refuse(ws, 'No hello in time.');
    }
  }, firstFrameMs);
  deadline.unref?.();
  const watchdog = setInterval(() => {
    if (Date.now() - lastFrame > SILENT_MS) {
      logError(`browser ${n ?? '?'} went silent; closing its connection`);
      ws.terminate();
    }
  }, 15_000);
  watchdog.unref?.();

  // This connection becomes browser n's live one, replacing any older one.
  const goOnline = (b: Stored) => {
    n = b.n;
    conn = new ExtensionCdp(ws);
    const old = live.get(b.n);
    live.set(b.n, { ws, conn, since: Date.now() });
    lastSeen.set(b.n, Date.now());
    if (old) refuse(old.ws, 'This browser connected again; this older connection is closed.');
    log(`browser ${b.n} online (${b.kind}${b.version ? ` ${b.version}` : ''})${old ? ', replacing an older connection' : ''}`);
    fire(onlineFns, b.n, conn);
  };

  const first = async (msg: Record<string, unknown>) => {
    if (msg.protocol !== PROTOCOL) {
      logError(`refused protocol ${String(msg.protocol)}`);
      return refuse(ws, 'Update the EXTREMELY extension');
    }
    await ready;
    if (msg.type === 'hello') {
      const b = browserForToken(msg.token);
      if (!b) {
        logError('refused a hello with an unknown token');
        return refuse(ws, "This browser isn't paired with this agency any more. Pair it again.");
      }
      if (n != null && n !== b.n) return refuse(ws, 'That token is for another browser.');
      b.kind = kindOf(msg.browser);
      b.version = versionOf(msg.version) ?? b.version;
      b.lastSeen = Date.now();
      void persist().catch(() => {});
      if (n == null) goOnline(b);
      // managed: an agents' profile the app opened, so the extension may close agent tabs
      // left behind in it (relay.js, sweepOrphans). Never said of a person's own browser.
      ws.send(JSON.stringify({ type: 'hello-ok', browser: b.n, name: b.name, protocol: PROTOCOL, ...(b.managed ? { managed: true } : {}) }));
      return;
    }
    if (msg.type === 'pair') {
      if (n != null) return refuse(ws, 'This connection is already paired.');
      const { got, browser: reserved } = takeCode(msg.code);
      if (got !== 'ok') {
        logError(`refused a pairing: ${got} code`);
        return refuse(ws, got === 'expired' ? 'That code has expired. Press Connect a browser again for a new one.' : "That code isn't right, or was already used. Press Connect a browser again for a new one.");
      }
      const kind = kindOf(msg.browser);
      const label = typeof msg.label === 'string' ? msg.label.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
      const token = randomBytes(32).toString('base64url');
      // Into a number it has already: an agents' profile's own (its code says which), or
      // a browser paired here before, which sends the token it holds with the code. A
      // browser pairing again must keep its number: its saved accounts and kept pages
      // are under it, and a new one left the old listed, offline for good.
      const b = reserved != null ? store.browsers.find(x => x.n === reserved && x.managed) : browserForToken(msg.token);
      if (reserved != null && !b) return refuse(ws, "That agents' profile was removed from EXTREMELY.");
      if (b) {
        // A new token replaces the old one, which stops working.
        const was = { tokenHash: b.tokenHash, kind: b.kind, version: b.version, lastSeen: b.lastSeen, paired: b.paired };
        Object.assign(b, { tokenHash: sha256(token), kind, version: versionOf(msg.version) ?? b.version, lastSeen: Date.now(), paired: Date.now() });
        try {
          await persist();
        } catch (e) {
          Object.assign(b, was);
          return refuse(ws, `The agency couldn't save this pairing: ${errText(e)}`);
        }
        log(`browser ${b.n} paired${reserved != null ? '' : ' again'} (${kind}${b.managed ? ", an agents' profile" : ''})`);
        ws.send(JSON.stringify({ type: 'paired', token, browser: b.n, name: b.name }));
        // Its older connection, if it's still open, is replaced.
        goOnline(b);
        return;
      }
      // A person's browser: the next number that's free, skipping profile folders the app
      // hasn't numbered yet - each becomes the browser with its own folder's number.
      const used = new Set([...store.browsers.map(b => b.n), ...reservedNumbers()]);
      let next = 1;
      while (used.has(next)) next++;
      const fresh: Stored = { n: next, name: label || (kind === 'edge' ? 'Edge' : 'Chrome'), kind, version: versionOf(msg.version), tokenHash: sha256(token), created: Date.now(), paired: Date.now(), lastSeen: Date.now() };
      store.browsers.push(fresh);
      try {
        await persist();
      } catch (e) {
        // Not saved means it wouldn't survive a restart: better to say so now.
        store.browsers = store.browsers.filter(x => x !== fresh);
        return refuse(ws, `The agency couldn't save this pairing: ${errText(e)}`);
      }
      log(`browser ${fresh.n} paired (${kind})`);
      ws.send(JSON.stringify({ type: 'paired', token, browser: fresh.n, name: fresh.name }));
      // The extension may carry on over this connection, or reconnect with hello.
      goOnline(fresh);
      return;
    }
    logError(`refused a first frame of type ${String(msg.type).slice(0, 30)}`);
    refuse(ws, 'Send hello or pair first.');
  };

  const queue: Record<string, unknown>[] = [];
  const drain = async () => {
    if (busy) return;
    busy = true;
    try {
      while (queue.length && ws.readyState === ws.OPEN) {
        const msg = queue.shift()!;
        if (msg.type === 'ping') {
          if (n != null) lastSeen.set(n, Date.now());
          ws.send(JSON.stringify({ type: 'pong' }));
        } else if (msg.type === 'hello' || msg.type === 'pair' || n == null) {
          await first(msg);
        } else if (conn) {
          conn.handle(msg);
        }
      }
    } catch (e) {
      logError('a frame failed:', errText(e));
      refuse(ws, 'Something went wrong in the agency.');
    } finally {
      busy = false;
    }
  };

  ws.on('message', data => {
    lastFrame = Date.now();
    const msg = parse(data);
    if (!msg) {
      logError(`browser ${n ?? '?'} sent a frame that isn't JSON; ignored`);
      return;
    }
    queue.push(msg);
    void drain();
  });
  ws.on('error', e => logError(`browser ${n ?? '?'} connection error:`, e.message));
  ws.on('close', () => {
    clearTimeout(deadline);
    clearInterval(watchdog);
    const mine = conn;
    mine?.shut();
    if (n == null || live.get(n)?.conn !== mine) return; // never online, or replaced by a newer one
    live.delete(n);
    const b = store.browsers.find(x => x.n === n);
    if (b) {
      b.lastSeen = lastSeen.get(n) ?? Date.now();
      void persist().catch(() => {});
    }
    log(`browser ${n} offline`);
    fire(offlineFns, n);
  });
}

// --- Opening the connect page in the person's default browser (the local app only) -------

let opener = (url: string) => openDefaultBrowser(url);

function openDefaultBrowser(url: string) {
  // rundll32 rather than `cmd /c start`: no shell, so nothing in the address is parsed.
  const [cmd, args] = platform() === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : platform() === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(cmd, args as string[], { detached: true, stdio: 'ignore' });
  child.on('error', e => logError('could not open the default browser:', e.message));
  child.unref();
}

// The loopback connect page for a pairing link (contract: Pairing).
// close: a page the app opened in an agents' profile, which the extension closes once paired
// (each retry opened another, and they piled up). One the person opened stays, to say so.
export const connectPageUrl = (link: string, o: { close?: boolean } = {}) => `http://127.0.0.1:${linkPort()}/browser/connect${o.close ? '?close=1' : ''}#${link}`;

export function openConnectPage(link: string) {
  if (typeof link !== 'string' || link.length > 4000 || !/^eaa1:[A-Za-z0-9_-]+$/.test(link)) throw new Error("That isn't a pairing link.");
  opener(connectPageUrl(link));
  log('opened the connect page in the default browser');
}

// --- The connect page --------------------------------------------------------------------

const fromHere = (req: IncomingMessage) => /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(req.socket.remoteAddress ?? '');
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// The extension's content script (on loopback only) reads the link from the address's
// hash and pairs, then sets body[data-eaa] to "paired" or "error:<message>" and posts
// {eaa: 'paired' | 'error', error?}. Any other data-eaa value means it's there and
// working. Nothing within 4 s: no extension in this browser (or it's turned off), so
// the page offers this browser's store and keeps the code in the address. Content
// scripts only reach pages loaded after an install, so coming back from the store tab
// reloads the page, and the extension pairs then. The code lasts 10 minutes.
function connectPage(): string {
  const links = storeLinks();
  const fallback = 'https://extremely.agency/extension';
  const heading = 'Connecting';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading} · EXTREMELY</title>
<link rel="icon" type="image/png" href="${LOGO}">
<style>
${PAGE_CSS}
  .card { max-width: 30rem; }
  #install { margin-top: 22px; display: grid; gap: 14px; justify-items: center; }
  #install[hidden] { display: none; }
  #install p { color: #a8a8a8; line-height: 1.5; }
  #install a { color: inherit; }
  #add {
    display: inline-block; padding: 12px 26px; border-radius: 12px; background: #e6e6e6; color: #141414 !important;
    font-size: 16px; font-weight: 600; text-decoration: none; transition: transform 0.15s;
  }
  #add:hover { transform: translateY(-2px); }
  h1.ask span { animation: land 0.45s ease-out both; }
  .small { font-size: 13px; color: #7a7a7a; }
  .small button { all: unset; cursor: pointer; text-decoration: underline; }
</style></head>
<body><div class="card">
<img class="logo" src="${LOGO}" alt="">
<h1 id="h" class="wave">${letters(heading)}</h1>
<p id="status">Connecting this browser to EXTREMELY…</p>
<div id="install" hidden>
  <a id="add" target="_blank" rel="noopener"></a>
  <p>Then come back to this tab: it connects by itself.</p>
  <p class="small"><span id="other"></span>Added already? Turn it on in your extensions page, then <button id="again">try again</button>.</p>
</div>
</div>
<script>
const STORES = ${JSON.stringify({ chrome: links.chrome ?? '', edge: links.edge ?? '', fallback }).replace(/</g, '\u003c')};
const letters = t => [...t].map((c, i) => '<span style="--i:' + i + '">' + (c === ' ' ? '&nbsp;' : c.replace(/[&<>"]/g, x => '&#' + x.charCodeAt(0) + ';')) + '</span>').join('');
const h = document.getElementById('h'), p = document.getElementById('status'), install = document.getElementById('install');
let settled = false, seen = false, waitingForInstall = false;
function heading(word, cls) {
  document.title = word + ' · EXTREMELY';
  h.classList.add('swap');
  setTimeout(() => { h.className = cls; h.innerHTML = letters(word); }, 300);
}
function settle(ok, text) {
  if (settled) return;
  settled = true;
  waitingForInstall = false;
  install.hidden = true;
  p.hidden = false;
  // The code is spent either way; keep it out of the address bar and history.
  history.replaceState(null, '', location.pathname);
  // A reload (Edge waking a sleeping tab, a restored session, F5) comes back without the
  // code: the tab remembers how it ended, so it doesn't then say it isn't connected.
  try { sessionStorage.setItem('eaa-result', JSON.stringify({ ok, text })); } catch {}
  show(ok ? 'Connected' : 'Not connected', ok ? 'float' : 'still', text);
}
function show(word, cls, text) {
  settled = true;
  p.textContent = text;
  heading(word, cls);
}
function check() {
  const v = document.body.dataset.eaa || '';
  if (!v) return;
  seen = true;
  if (v === 'paired') settle(true, 'This browser is connected. You can close this tab.');
  else if (v.startsWith('error:')) settle(false, v.slice(6) || "The extension couldn't connect.");
}
new MutationObserver(check).observe(document.body, { attributes: true, attributeFilter: ['data-eaa'] });
addEventListener('message', e => {
  if (e.source !== window || !e.data || typeof e.data !== 'object' || !e.data.eaa) return;
  seen = true;
  if (e.data.eaa === 'paired') settle(true, 'This browser is connected. You can close this tab.');
  else if (e.data.eaa === 'error') settle(false, String(e.data.error || "The extension couldn't connect."));
});
if (!location.hash.startsWith('#eaa1:')) {
  let before = null;
  try { before = JSON.parse(sessionStorage.getItem('eaa-result') || 'null'); } catch {}
  if (before && typeof before.text === 'string') show(before.ok ? 'Connected' : 'Not connected', before.ok ? 'float' : 'still', before.text);
  // No code and nothing remembered: a used or old tab, which says nothing about whether
  // this browser is connected. EXTREMELY's Browsers list says that.
  else show('Link used', 'still', 'This connect link has been used or has expired, so there is nothing to do here. You can close this tab. To connect a browser, press Connect a browser in EXTREMELY.');
}
check();
// No extension: this browser's store (Edge has its own; other Chromium browsers use
// Chrome's), and the other one for anyone it guessed wrong.
function offerInstall() {
  const edge = navigator.userAgent.includes('Edg/');
  const mine = edge ? STORES.edge : STORES.chrome, theirs = edge ? STORES.chrome : STORES.edge;
  const add = document.getElementById('add');
  add.href = mine || STORES.fallback;
  add.textContent = mine ? 'Add EXTREMELY to ' + (edge ? 'Edge' : 'Chrome') : 'Get the EXTREMELY extension';
  if (mine && theirs) {
    const other = document.getElementById('other');
    const a = document.createElement('a');
    a.href = theirs; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = edge ? 'Chrome Web Store' : 'Edge Add-ons';
    other.append('Or get it from the ', a, '. ');
  }
  p.hidden = true;
  install.hidden = false;
  waitingForInstall = true;
  heading('Add the extension', 'ask');
}
document.getElementById('again').onclick = () => location.reload();
// Back from the store tab: load again, so a just-added extension sees this page.
addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && waitingForInstall && !seen && !settled) location.reload();
});
setTimeout(() => {
  if (seen || settled) return;
  offerInstall();
}, 4000);
</script></body></html>`;
}

// True when this request was the connect page. Served before sign-in (index.ts), so
// only to this computer: it's the person's own browser opening it.
export function handleBrowserConnectPage(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (url.pathname !== '/browser/connect') return false;
  if (req.method !== 'GET') {
    res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Not allowed.' }));
    return true;
  }
  if (!fromHere(req)) {
    logError('refused the connect page to a request not from this computer');
    res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Only on this computer.' }));
    return true;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(connectPage());
  return true;
}
