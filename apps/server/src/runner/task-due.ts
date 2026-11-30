import { all, one } from './db.js';

// A task's deadline (tasks.due_at): given with the task by a person (give_task) or a
// teammate (tasks.delegate_task). While an agent has open tasks due soon, it runs again
// as soon as a run ends - on top of its goals' pace - and goes back to that pace once
// they're done. Only while it gets somewhere: runs that finish none of them stop
// counting, so a task it can't do doesn't keep it running back to back.

const HOUR = 3_600_000;
// Due within this long (or overdue): soon enough to hurry for.
export const DUE_SOON_MS = 24 * HOUR;
// Runs in a row that finished none of its due tasks before the hurry stops.
const NO_PROGRESS_RUNS = 3;

// A due date as given: an ISO date or time ("2026-12-01", "2026-12-01T17:00"), or in so
// many hours or days ("in 6 hours", "2 days"). A date alone is the end of that day.
export function parseDue(raw: unknown, now = Date.now()): number | null {
  if (raw == null || String(raw).trim() === '') return null;
  const s = String(raw).trim();
  const rel = /^(?:in\s+)?(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|days?|d)$/i.exec(s);
  if (rel) return Math.round(now + Number(rel[1]) * (/^d/i.test(rel[2]) ? 24 : 1) * HOUR);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const t = Date.parse(dateOnly ? `${s}T23:59:59` : s);
  if (!Number.isFinite(t)) throw new Error(`due: "${s}" isn't a date. Give a date or time like 2026-12-01 or 2026-12-01T17:00, or "in 6 hours" / "in 2 days".`);
  return t;
}
export const dueText = (t: number | null | undefined) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '');

// Whether its open, soon-due tasks call for a run now (its last run ended, and it is
// still finishing some of them).
export function dueTasksHurry(agentId: string, now = Date.now()): boolean {
  const due = one<{ n: number; given: number | null }>("SELECT COUNT(*) AS n, MIN(created_at) AS given FROM tasks WHERE agent_id = ? AND status = 'open' AND due_at IS NOT NULL AND due_at <= ?", agentId, now + DUE_SOON_MS);
  if (!due?.n) return false;
  // Only runs since those tasks were given count: earlier ones never had them to do.
  const runs = all<{ started_at: number }>("SELECT started_at FROM runs WHERE agent_id = ? AND status != 'running' AND started_at >= ? ORDER BY started_at DESC LIMIT ?", agentId, due.given ?? 0, NO_PROGRESS_RUNS);
  if (runs.length < NO_PROGRESS_RUNS) return true;
  const since = runs[runs.length - 1].started_at;
  return (one<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE agent_id = ? AND status = 'done' AND done_at >= ?", agentId, since)?.n ?? 0) > 0;
}
