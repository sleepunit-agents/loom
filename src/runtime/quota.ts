import { DAY_MS } from '../core/day.js';

/** One provider observation for a subscription's allowance. Windows belong to
 * the account, never to the agent or machine using it. No credential values. */
export interface QuotaWindow {
  name: string;
  usage: number | null;
  readAt: string | null;
  resetsAt: string | null;
  durationMs: number;
  reserve?: number;
  /** The model or model series this limit belongs to (a weekly limit of one family, say). Absent or null: the
   * whole account's. A scoped window counts only for work on its model (windowsFor). */
  scope?: string | null;
}
export interface WindowCapacity {
  name: string;
  estimatedUsage: number | null;
  forecast: number | null;
  hasRoom: boolean;
  reserveLent: boolean;
}
/** The one coarse word every reader of an account gets. It is said from what was observed, never from room:
 * "almost full" only when a current reading observed 85% or more. "no reading": no current, usable reading says
 * how full it is (never read, a day old, past its reset, or the last provider read failed). "not signed in": no
 * valid sign-in of it anywhere (accountLevel). Room and placement are worked out apart from the word. */
export type AccountLevel = 'plenty' | 'getting full' | 'almost full' | 'no reading' | 'not signed in';
export interface AccountCapacity {
  hasRoom: boolean;
  /** What the current readings observed: plenty, getting full, almost full, or no reading. Not room. */
  level: AccountLevel;
  /** Private diagnostics; the query door exposes only label/level to others. */
  windows: WindowCapacity[];
}

function time(value: string): number {
  const result = Date.parse(value);
  if (!Number.isFinite(result)) throw new Error('Invalid quota time');
  return result;
}

/** The one staleness rule for a window's reading, shared by accountCapacity (room and level) and by the wake of
 * anything that shows the level (levelChangesAt), so the two cannot drift. A reading is usable from its read time,
 * inside its window, until it is a day old or the window resets. `changesAt` is the next moment that can change
 * with no write: the read time or window start still to come, the day's end, or the reset. */
export function currentReading(window: Pick<QuotaWindow, 'usage' | 'readAt' | 'resetsAt' | 'durationMs'>, current: number): { usable: boolean; changesAt: number | null } {
  if (window.resetsAt === null || window.readAt === null || window.usage === null) return { usable: false, changesAt: null };
  const reset = time(window.resetsAt), read = time(window.readAt), start = reset - window.durationMs;
  const usable = read <= current && current - read < DAY_MS && current < reset && current >= start;
  const ahead = [read, start, read + DAY_MS, reset].filter(at => at > current);
  return { usable, changesAt: ahead.length ? Math.min(...ahead) : null };
}

/** The next moment an account's level can change with no write because a reading turns current or stale
 * (currentReading), or undefined when none is ahead or the windows cannot be read (then the level is fixed too). */
export function levelChangesAt(windows: readonly QuotaWindow[], now: string): number | undefined {
  try {
    const current = time(now);
    const next = Math.min(...windows.map(window => currentReading(window, current).changesAt ?? Infinity));
    return Number.isFinite(next) ? next : undefined;
  } catch { return undefined; }
}

/** Pure calculation; the shared schema owns storage and the caller owns refresh.
 * Project the observed average rate forward, so an aging observation does not
 * keep granting its old headroom. The reserve starts at 5%; in the final 10%
 * of a window it can be lent if that rate forecasts usage strictly below 100%.
 * Missing, future, expired or day-old observations cannot establish available capacity.
 * In particular, passing a reset never fabricates a fresh provider reading.
 */
export function accountCapacity(windows: readonly QuotaWindow[], now: string): AccountCapacity {
  const current = time(now);
  // Each window's observed usage while its reading is current, else null: the display level's input (no projection).
  const observed: (number | null)[] = [];
  const results = windows.map((window): WindowCapacity => {
    observed.push(null);
    const reserve = window.reserve ?? 0.05;
    const reset = window.resetsAt === null ? null : time(window.resetsAt);
    if (!window.name || !Number.isFinite(window.durationMs) || window.durationMs <= 0
      || !Number.isFinite(reserve) || reserve < 0 || reserve > 1
      || (window.usage !== null && (!Number.isFinite(window.usage) || window.usage < 0))) {
      throw new Error('Invalid quota window');
    }
    if (reset === null) return { name: window.name, estimatedUsage: null, forecast: null, hasRoom: false, reserveLent: false };
    const start = reset - window.durationMs;
    const read = window.readAt === null ? null : time(window.readAt);
    if (read !== null && (read < start || read >= reset)) throw new Error('Quota observation outside its window');
    const unavailable: WindowCapacity = { name: window.name, estimatedUsage: null, forecast: null, hasRoom: false, reserveLent: false };
    if (!currentReading(window, current).usable || read === null || window.usage === null) return unavailable;
    observed[observed.length - 1] = window.usage;
    const elapsed = read - start;
    // At the very beginning no elapsed sample exists to establish a rate.
    // The observed amount is usable, but cannot justify lending a reserve.
    const rate = elapsed > 0 ? window.usage / elapsed : null;
    const estimatedUsage = rate === null ? window.usage : Math.max(window.usage, rate * (current - start));
    const forecast = rate === null ? null : rate * window.durationMs;
    const normalRoom = estimatedUsage < 1 - reserve;
    // Compare the observed fraction directly with elapsed time: computing a
    // rate first can round an exact 100% forecast just below one.
    const lendable = current >= reset - window.durationMs * 0.1 && elapsed > 0
      && window.usage < elapsed / window.durationMs;
    const reserveLent = !normalRoom && estimatedUsage < 1 && lendable;
    return { name: window.name, estimatedUsage, forecast, hasRoom: normalRoom || reserveLent, reserveLent };
  });
  const hasRoom = results.length > 0 && results.every(window => window.hasRoom);
  // The word is what was observed, not the projection placement uses: a high current reading is "almost full"
  // whatever else is unknown; otherwise one window without a current reading (or none at all) is "no reading".
  const usage = observed.reduce<number>((maximum, value) => Math.max(maximum, value ?? 0), 0);
  const unread = !observed.length || observed.some(value => value === null);
  const level: AccountLevel = usage >= 0.85 ? 'almost full' : unread ? 'no reading' : usage >= 0.5 ? 'getting full' : 'plenty';
  return { hasRoom, level, windows: results };
}

/** The word said of an account, from its sign-ins, the recorded outcome of its last provider read, and what its
 * current readings observed (accountCapacity's level). Room plays no part, and is not changed here. */
export function accountLevel(readingLevel: AccountLevel, state: { signedIn: boolean; readSucceeded: boolean }): AccountLevel {
  if (!state.signedIn) return 'not signed in';
  if (!state.readSucceeded) return 'no reading';
  return readingLevel;
}

/** The windows that bind work on one model: the account's own, and those scoped to that model or its series.
 * With no model, only the account's own: a limit of one model never holds back the others. */
export function windowsFor<T extends { scope?: string | null }>(windows: readonly T[], model?: { model: string; series?: string }): T[] {
  return windows.filter(window => window.scope == null || (!!model && (window.scope === model.model || window.scope === model.series)));
}

/** The most an availability score can be: a window this close to its reset with room left is as good as it gets. */
export const AVAILABILITY_MAX = 100;
/** The least fraction of a window counted as left, so that a window about to reset does not divide by nearly nothing. */
const LEFT_MIN = 1 / AVAILABILITY_MAX;
export interface WindowAvailability { name: string; score: number | null }
export interface Availability {
  /** The worst window's score, or null when any window has no usable estimate (no room, as accountCapacity says). */
  score: number | null;
  /** The window that set it. */
  window: string | null;
  windows: WindowAvailability[];
}

/** How available an account is for one start, from accountCapacity's own projection (no second forecast).
 * Per window: the room left (1 minus the estimated usage) over the fraction of the window left before it
 * resets. 1 is on pace to use exactly all of it at the reset; above 1 is room that would go unused, below 1 is
 * spending ahead of pace. The score is the worst window's, since any one of them can stop the work.
 * Edges: usage at or over 1 scores 0, never below; the fraction left is floored at 1/AVAILABILITY_MAX, so a window
 * about to reset scores at most AVAILABILITY_MAX; a window at or past its reset, or with a stale, missing or
 * future reading, has no estimate (accountCapacity) and the whole score is null: no room, as before. */
export function availability(windows: readonly QuotaWindow[], now: string): Availability {
  const current = time(now);
  const capacity = accountCapacity(windows, now);
  const scored = windows.map((window, index): WindowAvailability => {
    const estimate = capacity.windows[index].estimatedUsage;
    if (estimate === null || window.resetsAt === null) return { name: window.name, score: null };
    const left = (time(window.resetsAt) - current) / window.durationMs;
    if (!(left > 0)) return { name: window.name, score: null };
    const room = Math.max(0, 1 - estimate);
    return { name: window.name, score: Math.min(AVAILABILITY_MAX, room / Math.max(left, LEFT_MIN)) };
  });
  if (!scored.length || scored.some(window => window.score === null)) {
    const missing = scored.find(window => window.score === null);
    return { score: null, window: missing?.name ?? null, windows: scored };
  }
  // The worst window; on equal scores the first named in byte order, so the record does not depend on row order.
  const worst = scored.reduce((a, b) => b.score! < a.score! || (b.score === a.score && b.name < a.name) ? b : a);
  return { score: worst.score, window: worst.name, windows: scored };
}
