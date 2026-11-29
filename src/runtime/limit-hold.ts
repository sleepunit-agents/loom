/** How long an attempt that ran out of room holds its account to have none (jobs.limited_until).
 *
 * A job that failed on a usage limit, or was rate-limited, is tried again at the normal backoff (Jobs.retry), and
 * placement passes its account over until the hold ends (placement.ts), so the next attempt goes to another
 * account with room instead of waiting for this one to reset. The provider's readings lag, so without the hold
 * the next attempt could be placed on the same account before a reading says it is full. */
import { and, gt, isNotNull } from 'drizzle-orm';
import type { DataDatabase } from '../core/data/database.js';
import { jobs } from '../core/data/schema.js';
import { readAccountWindows } from './account-windows.js';
import { accountCapacity, windowsFor } from './quota.js';
import { limitFailure, usedUp, type JobFailure } from './job-failure.js';

/** A 429 that named no used-up window is most often over in minutes: it does not hold the account for a window's length. */
export const RATE_LIMIT_HOLD_MS = 0.25 * 3_600_000;
/** A used-up limit with no reset time from the harness or the readings. */
export const USAGE_LIMIT_HOLD_MS = 3_600_000;
/** The longest any hold lasts: a week, the longest window any provider reports. */
export const LIMIT_HOLD_MAX_MS = 7 * 24 * 3_600_000;

/** Until when the failed attempt holds its account, or undefined for a failure that is no limit.
 * In order: the reset time the harness gave with the error; for a used-up limit with none, the reset of the
 * fullest window among the account's own and those scoped to `model`, the model the attempt ran on (quota.ts,
 * windowsFor; another model's limit is not this one's), as the stored readings estimate it now (the window most likely to be the one that
 * was hit; on equal estimates, the later reset); else a fixed hold (RATE_LIMIT_HOLD_MS for a bare 429,
 * USAGE_LIMIT_HOLD_MS for a used-up limit). Never past LIMIT_HOLD_MAX_MS, never at or before `at`. */
export function limitHold(db: DataDatabase, failure: JobFailure | undefined, account: string | null, at: string, model?: { model: string; series?: string }): string | undefined {
  if (!account || !failure || !limitFailure(failure)) return undefined;
  const now = Date.parse(at);
  let until = failure.resetsAt ? Date.parse(failure.resetsAt) : NaN;
  if (!(until > now) && usedUp(failure)) {
    try {
      const windows = windowsFor(readAccountWindows(db, account), model);
      const estimates = accountCapacity(windows, at).windows;
      let fullest = -1;
      windows.forEach((window, index) => {
        const usage = estimates[index].estimatedUsage, reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
        if (usage === null || !(reset > now)) return;
        if (usage > fullest || (usage === fullest && reset > until)) { fullest = usage; until = reset; }
      });
    } catch { until = NaN; }
  }
  if (!(until > now)) until = now + (usedUp(failure) ? USAGE_LIMIT_HOLD_MS : RATE_LIMIT_HOLD_MS);
  return new Date(Math.min(until, now + LIMIT_HOLD_MAX_MS)).toISOString();
}

/** Each account a recent attempt holds, with when its last hold ends. Read through jobs_limited_idx. */
export function heldAccounts(db: DataDatabase, at: string): Map<string, string> {
  const held = new Map<string, string>();
  for (const row of db.select({ account: jobs.account, until: jobs.limitedUntil }).from(jobs)
    .where(and(isNotNull(jobs.limitedUntil), gt(jobs.limitedUntil, at))).all()) {
    if (!row.account || !row.until) continue;
    const before = held.get(row.account);
    if (!before || Date.parse(row.until) > Date.parse(before)) held.set(row.account, row.until);
  }
  return held;
}
