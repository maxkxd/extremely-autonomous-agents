import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Code2, ExternalLink, Hammer, Hand, Plug, SendHorizontal, User, X } from 'lucide-react';
import { siClaude, siCursor, type SimpleIcon } from 'simple-icons';
import { ACCOUNT, AGENTS, type ResourceRequest } from './data';
import { DEPARTMENT_ICON } from './Sidebar';
import { visibleApprovals, type ApprovalScope } from './Approvals';
import { doneInBrowser, sendRequestMessage, sendToIde, showInBrowser } from './builder';
import { RichText } from './RichText';
import { Loading, Skel } from './Skeleton';
import { useOffline } from './offline';
import { isAdmin, myAccountId, scoped } from './account';
import { scrollToCard } from './scrollToCard';
import { notify, notifyError } from './Notices';
import { Spinner } from './Busy';

// A request waiting for a sign-in the whole organization shares (Gmail, Square...)
// is everyone's to see, not just its agent's owner's: a teammate's request can
// point at it ("the same connection as request #4"). Acting on it stays theirs.
// A teammate's shared sign-in request a member sees but can't answer (visibleRequests).
const theirsOf = (r: ResourceRequest) => !!ACCOUNT.org && !isAdmin() && !visibleApprovals([r], 'mine').length;
const ownerOf = (r: ResourceRequest) => agentOf(r).owner || 'its owner';

export function visibleRequests(list: ResourceRequest[], scope: ApprovalScope): ResourceRequest[] {
  if (!ACCOUNT.org || scope === 'all') return list;
  const mine = new Set(visibleApprovals(list, scope));
  return list.filter(r => mine.has(r) || !!r.waitingOn);
}

// How a request left the page: you did it, or you rejected it. (One the Fleet
// Engineer settles is closed on the server.)
export type RequestResolution = 'diy' | 'rejected';

// The AI assistants a request can be handed to (runner/ide.ts), and that
// Settings > Connectors connects the agency to in one click (runner/assistant.ts).
// Apps people use, not terminals: ChatGPT, claude.ai and Microsoft Copilot
// can't reach an address on this computer, so they aren't here.
export const AI_IDES = {
  'claude-desktop': { name: 'Claude Desktop', logo: siClaude },
  cursor: { name: 'Cursor', logo: siCursor },
} satisfies Record<string, { name: string; logo: SimpleIcon | null }>;

export type IdeId = keyof typeof AI_IDES;

// Which AI assistant you use (Settings > Account); the button's name and logo follow it.
const IDE_KEY = 'eaa.ide';
export function yourIde(): IdeId {
  try {
    const v = localStorage.getItem(IDE_KEY);
    if (v && v in AI_IDES) return v as IdeId;
  } catch {
    // Storage unavailable - use the default.
  }
  return 'claude-desktop';
}
export function setYourIde(id: IdeId) {
  try {
    localStorage.setItem(IDE_KEY, id);
  } catch {
    // Storage unavailable - it lasts until the page reloads.
  }
}

// Requests start closed. The ones you open stay open, and closing one keeps it
// closed: remembered per person, per agency, on this computer. Opening one for
// you (a link to it) doesn't count as your choice.
const openKey = () => scoped(`eaa.requestsOpen.${myAccountId() ?? 'local'}`);
function openedByYou(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(openKey()) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}
function rememberOpen(id: string, open: boolean) {
  const all = openedByYou();
  if (open) all.add(id);
  else all.delete(id);
  try {
    localStorage.setItem(openKey(), JSON.stringify([...all]));
  } catch {
    // Storage unavailable - it lasts until the page reloads.
  }
}
// Open or closed as you left it; the row's toggle remembers each click.
function useRememberedOpen(id: string): [boolean, (open: boolean) => void, () => void] {
  const [open, setOpen] = useState(() => openedByYou().has(id));
  const toggle = () =>
    setOpen(o => {
      rememberOpen(id, !o);
      return !o;
    });
  return [open, setOpen, toggle];
}

export function IdeLogo({ logo }: { logo: SimpleIcon | null }) {
  if (!logo) return <Code2 size={15} strokeWidth={1.9} />;
  return (
    // A black logo (Cursor's) takes the text colour: on the dark app it disappeared.
    <svg viewBox="0 0 24 24" width={15} height={15} role="img" aria-hidden fill={logo.hex === '000000' ? 'currentColor' : `#${logo.hex}`}>
      <path d={logo.path} />
    </svg>
  );
}

const EXIT_MS = 620;
const COLLAPSE_MS = 240;

const agentOf = (r: ResourceRequest) => AGENTS.find(a => a.id === r.agentId)!;

function timeAgo(minutes: number): string {
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}

type Message = { from: 'you' | 'engineer'; text: string };
type Drawer = 'diy' | 'reject';

const DRAWER_HINT: Record<Drawer, string> = {
  diy: 'What you did and how it fixed it, the agent will see this (optional)',
  reject: 'Reason for rejecting, the agent will see this (optional)',
};

// One request: what the agent asked, and its conversation with the Fleet
// Engineer (kept on the server; what you just sent shows until it's there).
// Where it stands is the server's: the engineer has it, it waits on you, or
// its go-live waits on approval.
function RequestRow({
  request,
  showOwner,
  onDecide,
  onGone,
  onOpenApprovals,
  refs,
  spotlight,
  replyFirst = false,
  onFocused,
}: {
  request: ResourceRequest;
  showOwner: boolean;
  onDecide: (r: RequestResolution, note: string) => void;
  onGone: () => void;
  onOpenApprovals: (approvalId?: string | null) => void; // takes you to that approval
  refs: RequestRefs; // other requests named in its text, as links
  spotlight: boolean; // you came here for this one - open it, centre it and glow
  replyFirst?: boolean; // and to suggest something else: the reply box focused
  onFocused: () => void;
}) {
  const agent = agentOf(request);
  const DeptIcon = DEPARTMENT_ICON[agent.department];
  // A teammate's shared one (theirs) is answered by them: shown after your own.
  const theirs = theirsOf(request);
  const [open, setOpen, toggleOpen] = useRememberedOpen(`r:${request.id}`);
  // Arriving for this one (a link from another request): open, centred, a blue glow.
  const wrapRef = useRef<HTMLDivElement>(null);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [spotlit, setSpotlit] = useState(false);
  useEffect(() => {
    if (!spotlight) return;
    setOpen(true);
    // Its top into view (an open request can be taller than the window), following
    // it while it opens and the list above settles.
    scrollToCard(wrapRef.current, 'start');
    setSpotlit(true);
    if (replyFirst) (setSuggesting(true), window.setTimeout(() => replyRef.current?.focus({ preventScroll: true }), 360));
    onFocused();
    window.setTimeout(() => setSpotlit(false), 2600);
  }, [spotlight]);
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [note, setNote] = useState('');
  const [echo, setEcho] = useState<Message[]>([]);
  const mineBefore = useRef(0);
  const serverThread = request.liveThread ?? [];
  useEffect(() => {
    if (echo.length && serverThread.filter(m => m.from === 'you').length >= echo.length + mineBefore.current) setEcho([]);
  }, [serverThread.length]);
  const thread: Message[] = [...serverThread, ...echo];
  const [draft, setDraft] = useState('');
  // Nothing here can be sent or decided while the host is offline, nor on a teammate's
  // shared sign-in request (shown to everyone, theirs or an admin's to answer).
  const off = useOffline() ?? (theirs ? `Only ${ownerOf(request)} or an admin can answer this request` : null);
  const [leaving, setLeaving] = useState<RequestResolution | 'done' | null>(null);
  const [collapsing, setCollapsing] = useState(false);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const later = (ms: number, fn: () => void) => timers.current.push(window.setTimeout(fn, ms));

  // Closed elsewhere - done (green, off to the right) or turned down (red, off to
  // the left) - it leaves like one you closed, open or folded.
  useEffect(() => {
    if (!request.closedAs || leaving) return;
    setDrawer(null);
    setLeaving(request.closedAs);
    later(EXIT_MS, () => setCollapsing(true));
    later(EXIT_MS + COLLAPSE_MS, onGone);
  }, [request.closedAs]);

  const resolve = (r: RequestResolution) => {
    if (leaving) return;
    setDrawer(null);
    setLeaving(r);
    onDecide(r, note);
    later(EXIT_MS, () => setCollapsing(true));
    later(EXIT_MS + COLLAPSE_MS, onGone);
  };

  const send = (text: string) => {
    const mine = text.trim();
    if (!mine || leaving || !request.live) return;
    mineBefore.current = serverThread.filter(m => m.from === 'you').length;
    setEcho(e => [...e, { from: 'you', text: mine }]);
    setDraft('');
    sendRequestMessage(request.live, mine).catch(e => {
      setEcho([]);
      setDraft(mine);
      notifyError(e);
    });
  };

  // Your AI assistant opens on the request: Claude Desktop as a new chat with it typed
  // in; Cursor on the request's folder, with the prompt on the clipboard to paste.
  const [sending, setSending] = useState(false);
  const sendIde = async () => {
    if (!request.live) return;
    setSending(true);
    try {
      const r = await sendToIde(request.live, yourIde());
      if (yourIde() === 'claude-desktop') return; // a new chat, with the request typed in
      await navigator.clipboard?.writeText(r.prompt).catch(() => {});
      if (!r.opened)
        notify(`${r.ide} isn't installed where the app can start it. The request is ready in ${r.folder} - open that folder in ${r.ide} and paste the prompt (copied).`, 'info', {
          label: 'Copy folder path',
          run: () => void navigator.clipboard?.writeText(r.folder).catch(() => {}),
        });
      else notify(`${r.ide} is opening the request's folder. Paste the prompt (copied) into its chat.`, 'done');
    } catch (e) {
      notifyError(e);
    } finally {
      setSending(false);
    }
  };

  const openDrawer = (kind: Drawer, e: React.MouseEvent) => {
    if (e.shiftKey) return resolve(kind === 'diy' ? 'diy' : 'rejected'); // shift-click: no note
    setDrawer(d => (d === kind ? null : kind));
  };

  const waitingOnApproval = request.stage === 'approval';
  const waitingOnYou = !leaving && (request.stage === 'waiting_you' || request.stage === 'person');
  const engineerOnIt = !leaving && (request.stage === 'engineer' || echo.length > 0);
  const typing = !!request.busy || echo.length > 0;

  return (
    <div className={`request-wrap${collapsing ? ' collapsing' : ''}`} ref={wrapRef}>
      <article className={`request${open ? ' open' : ''}${leaving ? ` leaving ${leaving}` : spotlit ? ' spotlit' : ''}`}>
        <button className="request-row" onClick={toggleOpen} aria-expanded={open}>
          <ChevronRight size={15} className="request-chevron" />
          <DeptIcon size={15} strokeWidth={1.75} className="request-dept" />
          <span className="request-agent">{agent.name}</span>
          <span className="request-summary">{request.summary}</span>
          {/* Turning only while a run of its is on this one or booked for it: a request
              left at its stage with neither spun "forever" (it's woken again, engineer.ts). */}
          {engineerOnIt && (
            <span className={`request-status${typing ? ' working' : ''}`} title={typing ? undefined : 'With the Agency Engineer: it picks this up on its next run'}>
              {typing && <Spinner size={12} />}
              Agency Engineer
            </span>
          )}
          {waitingOnYou && theirs && <span className="request-status">Waiting on {ownerOf(request)}</span>}
          {waitingOnYou && !theirs && <span className="request-status waiting">Waiting on you</span>}
          {waitingOnApproval && <span className="request-status approval">Waiting on approval</span>}
          {/* A teammate's shared one already names them ("Waiting on Sam Rivera"). */}
          {(showOwner || (theirs && !waitingOnYou)) && (
            <span className="request-owner" title="Owner">
              <User size={12} strokeWidth={1.75} />
              {agent.owner}
            </span>
          )}
          <span className="request-time">{timeAgo(request.minutesAgo)}</span>
        </button>

        <div className="request-expand" {...(open ? {} : { inert: '' })}>
          <div className="request-clip">
            <div className="request-body">
              <div className="request-detail">
                <RichText text={request.detail} {...refs} request={request.live} />
              </div>

              {/* Conversation with the Agency Engineer. */}
              <div className="eng-chat">
                {thread.map((m, i) => (
                  <div key={i} className={`eng-msg ${m.from}`}>
                    {m.from === 'engineer' && (
                      <span className="eng-by">
                        <Hammer size={12} strokeWidth={1.9} />
                        Agency Engineer
                      </span>
                    )}
                    <div className="eng-text">
                      <RichText text={m.text} {...refs} request={request.live} />
                    </div>
                  </div>
                ))}
                {typing && (
                  <div className="eng-msg engineer">
                    <span className="eng-by">
                      <Hammer size={12} strokeWidth={1.9} />
                      Agency Engineer
                    </span>
                    <div className="eng-text typing">
                      <span />
                      <span />
                      <span />
                    </div>
                  </div>
                )}
                {waitingOnApproval && (
                  <button className="rq-btn open-approvals" onClick={() => onOpenApprovals(request.approvalId)}>
                    Open Approvals
                  </button>
                )}
                {open && !leaving && (
                  <div className="eng-composer">
                    <textarea
                      ref={replyRef}
                      className="reject-reason"
                      rows={2}
                      placeholder={suggesting ? 'What do you use instead? The Agency Engineer sets that up' : 'Reply to the Agency Engineer'}
                      disabled={!!off}
                      title={off ?? undefined}
                      value={draft}
                      onChange={e => setDraft(e.target.value)}
                      onKeyDown={e => {
                        // Enter sends, Shift+Enter is a new line.
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          if (draft.trim() && !off) send(draft);
                        }
                      }}
                    />
                    <div className="reject-actions">
                      <span className="drawer-hint">Don't paste API keys or passwords here - they go in Settings &gt; Connectors.</span>
                      <button className="ap-btn confirm-engineer" onClick={() => send(draft)} disabled={!draft.trim() || !!off} title={off ?? (!draft.trim() ? 'Type your reply first' : undefined)}>
                        <SendHorizontal size={14} strokeWidth={1.9} />
                        Send
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* A page an agent kept for you: a tab in your own browser. Closing it answers the request. */}
              {request.kept && request.live != null && !leaving && <OwnBrowserStep request={request.live} google={/accounts\.google\.com/i.test(`${request.summary} ${request.detail}`)} />}

              <div className="request-actions">
                {/* Your AI assistant, with this request and the agency's tools as you (runner/ide.ts). */}
                <button
                  className="rq-btn ide"
                  disabled={!!leaving || sending || !!off}
                  title={off ?? `Opens ${AI_IDES[yourIde()].name} on this request. Connect it to your agency in Settings > Connectors so it can work on it.`}
                  onClick={sendIde}
                >
                  <IdeLogo logo={AI_IDES[yourIde()].logo} />
                  Send to {AI_IDES[yourIde()].name}
                </button>

                <div className="request-own">
                  <button
                    className={`rq-btn diy${drawer === 'diy' ? ' on' : ''}`}
                    onClick={e => openDrawer('diy', e)}
                    disabled={!!leaving || !!off}
                    title={off ?? "Done it yourself? Mark it done - say what you did, if you like (shift-click: no note)"}
                  >
                    <Hand size={14} strokeWidth={1.9} />
                    DIY
                  </button>
                  <button
                    className={`rq-btn reject${drawer === 'reject' ? ' on' : ''}`}
                    onClick={e => openDrawer('reject', e)}
                    disabled={!!leaving || !!off}
                    title={off ?? 'Shift-click to reject without a reason'}
                  >
                    <X size={14} strokeWidth={2.25} />
                    Reject
                  </button>
                </div>
              </div>

              {/* DIY / Reject note: same slide-open box as Approvals, optional. */}
              <div className={`reject-drawer${drawer ? ' open' : ''}`} {...(drawer ? {} : { inert: '' })}>
                <div className="reject-clip">
                  <div className="reject-inner">
                    <textarea
                      className="reject-reason"
                      placeholder={drawer ? DRAWER_HINT[drawer] : ''}
                      value={note}
                      onChange={e => setNote(e.target.value)}
                      rows={2}
                    />
                    <div className="reject-actions">
                      <button className="ap-btn ghost" onClick={() => setDrawer(null)}>
                        Cancel
                      </button>
                      <button
                        className={`ap-btn ${drawer === 'reject' ? 'confirm-reject' : 'confirm-diy'}`}
                        disabled={!!off}
                        title={off ?? undefined}
                        onClick={() => resolve(drawer === 'reject' ? 'rejected' : 'diy')}
                      >
                        {drawer === 'reject' ? (
                          <>Reject</>
                        ) : (
                          <>
                            <Check size={14} strokeWidth={2.25} />
                            Mark done
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              {/* Its number, which other requests (and the Agency Engineer) refer to it by. */}
              {request.live && <span className="request-id">#{request.live}</span>}
            </div>
          </div>
        </div>
      </article>
    </div>
  );
}

// Other requests named in a request's text ("request #41"): which can be opened
// (they're on this page), and how.
export type RequestRefs = { onRequest: (id: number) => void; canOpen: (id: number) => boolean; onSettings: (integration: string | null) => void };

// Several requests waiting on you to connect the same thing are one job, so one
// item: what to connect, what it unblocks, the Agency Engineer's steps and the
// button to it. The requests themselves are underneath, folded.
// Requests waiting on you to connect the same thing, by connection.
function connectionGroups<T extends Pick<ResourceRequest, 'stage' | 'waitingOn' | 'closedAs'>>(list: T[]) {
  const by = new Map<string, T[]>();
  for (const r of list) if (r.stage === 'waiting_you' && r.waitingOn && !r.closedAs) by.set(r.waitingOn.id, [...(by.get(r.waitingOn.id) ?? []), r]);
  return by;
}

// Folded into another request for the same connection (runner: joined_to) that's on the page
// too, past waiting on you: that one's card covers it, so it isn't a card of its own.
const folded = <T extends Pick<ResourceRequest, 'stage' | 'joinedTo' | 'live'>>(r: T, list: T[]) =>
  r.stage !== 'waiting_you' && !!r.joinedTo && list.some(x => x.live === r.joinedTo);

// How many items the page shows: the same-connection ones count once (the badge
// said 39 for a page of 16).
export function requestItems<T extends Pick<ResourceRequest, 'stage' | 'waitingOn' | 'closedAs' | 'joinedTo' | 'live'>>(list: T[]) {
  const extra = [...connectionGroups(list).values()].reduce((n, g) => n + Math.max(0, g.length - 1), 0);
  return list.length - extra - list.filter(r => folded(r, list)).length;
}

function ConnectGroup({ name, members, row, refs, focus }: { name: string; members: ResourceRequest[]; row: (r: ResourceRequest) => React.ReactNode; refs: RequestRefs; focus: number | null }) {
  // Every one of them a teammate's (shared, not yours to answer): closed, saying whose.
  const owners = members.every(theirsOf) ? [...new Set(members.map(ownerOf))].join(', ') : null;
  const [open, setOpen, toggleOpen] = useRememberedOpen(`g:${name}`);
  const [list, setList] = useState(false);
  // Sent here for one of its requests: show it, so that row can glow.
  const holds = members.some(m => m.live === focus);
  useEffect(() => {
    if (!holds) return;
    setOpen(true);
    setList(true);
  }, [holds]);
  const agents = [...new Set(members.map(m => AGENTS.find(a => a.id === m.agentId)?.name ?? m.agentId))];
  // The latest steps from the Agency Engineer, on any of them.
  const latest = members.flatMap(m => (m.liveThread ?? []).filter(t => t.from === 'engineer').slice(-1).map(t => ({ text: t.text, live: m.live })))[0];
  const steps = latest?.text ?? '';
  // A reply goes to the request holding the Engineer's latest steps (else the first one
  // that isn't folded into another): the others for this connection ride on it.
  const target = latest?.live ?? (members.find(m => !m.joinedTo) ?? members[0])?.live;
  const off = useOffline() ?? (owners ? `Only ${owners} or an admin can answer these requests` : null);
  const [draft, setDraft] = useState('');
  const [sent, setSent] = useState<string[]>([]);
  // The Engineer answered: its new steps replace what you sent.
  useEffect(() => setSent([]), [steps]);
  const send = () => {
    const mine = draft.trim();
    if (!mine || off || target == null) return;
    setSent(s => [...s, mine]);
    setDraft('');
    sendRequestMessage(target, mine).catch(e => {
      setSent(s => s.filter(x => x !== mine));
      setDraft(mine);
      notifyError(e);
    });
  };
  return (
    <div className="request-wrap">
      <article className={`request connect-group${open ? ' open' : ''}`}>
        <button className="request-row" onClick={toggleOpen} aria-expanded={open}>
          <ChevronRight size={15} className="request-chevron" />
          <Plug size={15} strokeWidth={1.75} className="request-dept" />
          <span className="request-summary">Connect {name}</span>
          {owners ? <span className="request-status">Waiting on {owners}</span> : <span className="request-status waiting">Waiting on you</span>}
        </button>
        <div className="request-expand">
          <div className="request-clip">
            <div className="request-body">
              <p className="request-detail">
                Unblocks {agents.join(', ')} - {members.length} requests.
              </p>
              {steps && (
                <div className="request-detail">
                  <RichText text={steps} {...refs} request={latest?.live} />
                </div>
              )}
              {sent.length > 0 && (
                <div className="eng-chat">
                  {sent.map((t, i) => (
                    <div key={i} className="eng-msg you">
                      <div className="eng-text">{t}</div>
                    </div>
                  ))}
                </div>
              )}
              {open && (
                <div className="eng-composer">
                  <textarea
                    className="reject-reason"
                    rows={2}
                    placeholder="Reply to the Agency Engineer"
                    disabled={!!off}
                    title={off ?? undefined}
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    onKeyDown={e => {
                      // Enter sends, Shift+Enter is a new line.
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        send();
                      }
                    }}
                  />
                  <div className="reject-actions">
                    <span className="drawer-hint">Don't paste API keys or passwords here - they go in Settings &gt; Connectors.</span>
                    <button className="ap-btn confirm-engineer" onClick={send} disabled={!draft.trim() || !!off} title={off ?? (!draft.trim() ? 'Type your reply first' : undefined)}>
                      <SendHorizontal size={14} strokeWidth={1.9} />
                      Send
                    </button>
                  </div>
                </div>
              )}
              <button className="sbtn connect-group-list" onClick={() => setList(l => !l)}>
                {list ? 'Hide the requests' : `Show the ${members.length} requests`}
              </button>
              {list && <div className="connect-group-members">{members.map(row)}</div>}
            </div>
          </div>
        </div>
      </article>
    </div>
  );
}

export function Requests({
  pending,
  scope,
  agentFilter,
  onDecide,
  onGone,
  onOpenApprovals,
  refs,
  focus,
  focusReply = false,
  onFocused,
  loading = false,
}: {
  pending: ResourceRequest[];
  scope: ApprovalScope;
  agentFilter: string | null;
  onDecide: (id: string, r: RequestResolution, note: string) => void;
  onGone: (id: string) => void;
  onOpenApprovals: (approvalId?: string | null) => void;
  refs: RequestRefs;
  focus: number | null; // the request to bring into view (its number)
  focusReply?: boolean; // and its reply box ready to type in (Suggest alternative on a setup item)
  onFocused: () => void;
  loading?: boolean; // the list isn't in yet: placeholders, not "nothing waiting"
}) {
  // In the order they reached the page, oldest first among those that came
  // together: the Agency Engineer hands over older requests while you're reading
  // or answering a newer one, and each used to push it down under your cursor.
  const seen = useRef(new Map<string, number>());
  const oldestFirst = visibleRequests(pending, scope)
    .filter(r => !agentFilter || r.agentId === agentFilter)
    // Filed in the same minute (a pack's setup files a dozen at once): by number.
    .sort((a, b) => b.minutesAgo - a.minutesAgo || (a.live ?? 0) - (b.live ?? 0));
  for (const r of oldestFirst) if (!seen.current.has(r.id)) seen.current.set(r.id, seen.current.size);
  const arrived = oldestFirst.sort((a, b) => seen.current.get(a.id)! - seen.current.get(b.id)!);
  // Yours first; a teammate's shared ones after (they're theirs to answer).
  const shown = [...arrived.filter(r => !theirsOf(r)), ...arrived.filter(theirsOf)];

  if (loading && shown.length === 0)
    return (
      <div className="requests" aria-busy>
        <Loading what="requests" />
        {[0, 1, 2].map(i => (
          <div key={i} className="request skel-card skel-row" aria-hidden>
            <Skel w={15} h={15} r={4} />
            <Skel w={120} h={12} />
            <Skel w={i === 1 ? '38%' : '52%'} h={13} />
            <span className="skel-spacer" />
            <Skel w={92} h={18} r={10} />
            <Skel w={44} h={11} />
          </div>
        ))}
      </div>
    );
  if (shown.length === 0) {
    return (
      <div className="main-empty">
        <div>
          {scope === 'all' ? 'No requests are waiting.' : 'No requests are waiting on you.'}
        </div>
      </div>
    );
  }

  const row = (r: ResourceRequest) => (
    <RequestRow
      key={r.id}
      request={r}
      showOwner={!!ACCOUNT.org && scope === 'all'}
      onDecide={(res, note) => onDecide(r.id, res, note)}
      onGone={() => onGone(r.id)}
      onOpenApprovals={onOpenApprovals}
      refs={refs}
      spotlight={r.live === focus}
      replyFirst={r.live === focus && focusReply}
      onFocused={onFocused}
    />
  );
  // Two or more waiting on you to connect the same thing: one item, where the first of them was.
  const byConnection = connectionGroups(shown);
  const grouped = new Set([...byConnection.values()].filter(g => g.length > 1).flat().map(r => r.id));
  const placed = new Set<string>();
  return (
    <div className="requests">
      {shown.map(r => {
        if (folded(r, shown)) return null;
        if (!grouped.has(r.id)) return row(r);
        const { id, name } = r.waitingOn!;
        if (placed.has(id)) return null;
        placed.add(id);
        return <ConnectGroup key={`connect-${id}`} name={name} members={byConnection.get(id)!} row={row} refs={refs} focus={focus} />;
      })}
    </div>
  );
}

// A human step on a page an agent kept: a tab in your own browser (docs/browser-extension.md),
// brought to the front here. Closing that tab answers the request, and its agent hears.
// The request's own kept page: open it in the browser, then Done - which answers the
// request and gives the still-open tab back to the agent (closing the tab works too).
function OwnBrowserStep({ request, google }: { request: number; google?: boolean }) {
  const [busy, setBusy] = useState<'open' | 'done' | null>(null);
  const [opened, setOpened] = useState(false);
  const open = () => {
    setBusy('open');
    showInBrowser(request)
      .then(() => setOpened(true), notifyError)
      .finally(() => setBusy(null));
  };
  const done = () => {
    setBusy('done');
    doneInBrowser(request)
      .catch(notifyError)
      .finally(() => setBusy(null));
  };
  return (
    <div className="own-step">
      {opened ? (
        <>
          <button className="rq-btn finished" disabled={busy !== null} onClick={done}>
            {busy === 'done' ? <Spinner size={14} /> : <Check size={16} strokeWidth={2.25} />}
            Done
          </button>
          <button className="rq-btn" disabled={busy !== null} onClick={open}>
            {busy === 'open' ? (
              <>
                <Spinner size={14} />
                Opening…
              </>
            ) : (
              'Open it again'
            )}
          </button>
        </>
      ) : (
        <button className="rq-btn finished" disabled={busy !== null} onClick={open}>
          {busy === 'open' ? <Spinner size={14} /> : <ExternalLink size={16} strokeWidth={2.25} />}
          {busy === 'open' ? 'Opening…' : google ? 'Sign in to Google in your browser' : 'Open it in your browser'}
        </button>
      )}
    </div>
  );
}
