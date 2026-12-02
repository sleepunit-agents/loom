import { expect, it } from 'vitest';
import { accountCapacity, accountLevel, levelChangesAt, type QuotaWindow } from './quota.js';

const start = Date.parse('2026-11-14T00:00:00.000Z');
const hour = 3_600_000;
const at = (hours: number) => new Date(start + hours * hour).toISOString();
function window(usage: number, elapsed = 5, duration = 10): QuotaWindow {
  return { name: 'ten-hour', usage, readAt: at(elapsed), resetsAt: at(duration), durationMs: duration * hour };
}

it('combines windows of the actual account, with the tightest window limiting every agent', () => {
  const windows = [window(0.4), { ...window(0.96), name: 'week' }];
  const shared = accountCapacity(windows, at(5));
  expect(shared.hasRoom).toBe(false);
  expect(shared.level).toBe('almost full');
  expect(shared.windows[1]).toMatchObject({ hasRoom: false, reserveLent: false });
  expect(accountCapacity([window(0.4)], at(5))).toMatchObject({ hasRoom: true, level: 'plenty' });
  expect(accountCapacity([window(0.7)], at(5)).level).toBe('getting full');
});

it('lends the reserve near reset only when the observed rate predicts remaining capacity', () => {
  expect(accountCapacity([window(0.96, 9.8)], at(9.8))).toMatchObject({
    hasRoom: true, windows: [{ reserveLent: true, forecast: expect.closeTo(0.96 / 0.98) }],
  });
  expect(accountCapacity([window(0.96, 9.1)], at(9.1))).toMatchObject({
    hasRoom: false, windows: [{ reserveLent: false }],
  });
  expect(accountCapacity([window(0.95, 9.8)], at(9.8)).hasRoom).toBe(true);
  expect(accountCapacity([window(0.95, 8.9)], at(8.9)).hasRoom).toBe(false);
  expect(accountCapacity([window(1, 9.9)], at(9.9)).hasRoom).toBe(false);
});

it('accounts for time since observation, without inventing a fresh allowance at reset', () => {
  expect(accountCapacity([window(0.9, 9)], at(9.8))).toMatchObject({
    hasRoom: false, windows: [{ estimatedUsage: expect.closeTo(0.98), forecast: 1 }],
  });
  expect(accountCapacity([window(0.96, 9.8)], at(10))).toMatchObject({ hasRoom: false, level: 'no reading' });
  expect(accountCapacity([window(0.1, 6)], at(5)).hasRoom).toBe(false);
  expect(accountCapacity([], at(5))).toMatchObject({ hasRoom: false, level: 'no reading' });
  expect(accountCapacity([{ ...window(0.1), usage: null, readAt: null }], at(5)).hasRoom).toBe(false);
});

it('says "no reading", never "almost full", when no current reading says how full the account is', () => {
  // Never read: no windows at all, or a window the provider has not filled in.
  expect(accountCapacity([], at(5))).toMatchObject({ hasRoom: false, level: 'no reading' });
  expect(accountCapacity([{ ...window(0.1), usage: null, readAt: null }], at(5))).toMatchObject({ hasRoom: false, level: 'no reading' });
  expect(accountCapacity([{ ...window(0.1), resetsAt: null }], at(5))).toMatchObject({ hasRoom: false, level: 'no reading' });
  // Read once, but the reading is no longer current: a day old, or its window has reset.
  const weekly = window(0.1, 12, 168);
  expect(accountCapacity([weekly], at(36))).toMatchObject({ hasRoom: false, level: 'no reading' });
  expect(accountCapacity([window(0.1, 9)], at(10))).toMatchObject({ hasRoom: false, level: 'no reading' });
  // One window low and current, another without a reading: still not known.
  expect(accountCapacity([window(0.2), { ...window(0.1), name: 'week', usage: null, readAt: null }], at(5))).toMatchObject({ hasRoom: false, level: 'no reading' });
  // A real, current reading that is high is still "almost full", whatever the other windows say.
  expect(accountCapacity([window(0.9), { ...window(0.1), name: 'week', usage: null, readAt: null }], at(5))).toMatchObject({ hasRoom: false, level: 'almost full' });
});

it('names the next moment the level can change with no write, by the same rule accountCapacity reads', () => {
  const week = (read: number, reset: number, usage: number | null = 0.9): QuotaWindow => ({ name: 'week', usage, readAt: at(read), resetsAt: at(reset), durationMs: 168 * hour });
  const cases: [QuotaWindow[], number, number | undefined][] = [
    [[week(1, 100)], 1, 1 + 24], // the reading turns a day old first
    [[week(1, 10)], 1, 10], // the window resets first
    [[week(3, 100)], 2, 3], // a reading stamped ahead turns current at its time
    [[week(1, 100), { ...window(0.2, 5, 10), readAt: at(5) }], 5, 10], // the earliest of all windows
    [[week(1, 100, null)], 1, undefined], // nothing read: nothing will change by itself
    [[], 1, undefined],
  ];
  for (const [windows, now, expected] of cases) {
    const next = levelChangesAt(windows, at(now));
    expect(next, JSON.stringify({ now, expected })).toBe(expected === undefined ? undefined : start + expected * hour);
    if (next === undefined) continue;
    // Just before, the level is as it is now; at the moment, accountCapacity reads the windows differently.
    const before = accountCapacity(windows, new Date(next - 1).toISOString()), after = accountCapacity(windows, new Date(next).toISOString());
    expect(after.windows.map(w => w.estimatedUsage === null), JSON.stringify({ now })).not.toEqual(before.windows.map(w => w.estimatedUsage === null));
  }
});

it('says the level from sign-ins, the recorded read outcome and what was observed, never from room', () => {
  const ok = { signedIn: true, readSucceeded: true };
  const full = accountCapacity([window(0.97)], at(5)), unread = accountCapacity([], at(5)), roomy = accountCapacity([window(0.2)], at(5));
  // Signed in nowhere is its own state, whatever the reading, and even with room (room is kept as it is).
  expect(roomy.hasRoom).toBe(true);
  expect(accountLevel(roomy.level, { ...ok, signedIn: false })).toBe('not signed in');
  expect(accountLevel(full.level, { ...ok, signedIn: false })).toBe('not signed in');
  expect(accountLevel(unread.level, { ...ok, signedIn: false })).toBe('not signed in');
  // The last provider read failed: what the windows last held is not a reading, high or low.
  expect(accountLevel(full.level, { ...ok, readSucceeded: false })).toBe('no reading');
  expect(accountLevel(roomy.level, { ...ok, readSucceeded: false })).toBe('no reading');
  // Signed in and read: the reading speaks.
  expect(accountLevel(unread.level, ok)).toBe('no reading');
  expect(accountLevel(full.level, ok)).toBe('almost full');
  expect(accountLevel(roomy.level, ok)).toBe('plenty');
  // A large reserve closes admission at 45%, but 45% is plenty: the word is the reading, not the room.
  const reserved = accountCapacity([{ ...window(0.45), reserve: 0.6 }], at(5));
  expect(reserved).toMatchObject({ hasRoom: false, level: 'plenty' });
  expect(accountLevel(reserved.level, ok)).toBe('plenty');
});

it('says "almost full" from the observed usage, while room still uses the projection', () => {
  // Read at 45% half way through the window; near its end the projection says 89%, the reading still says 45%.
  const projected = accountCapacity([window(0.45, 5)], at(9.9));
  expect(projected.windows[0].estimatedUsage).toBeCloseTo(0.891);
  expect(projected.level).toBe('plenty');
  // At 50% read half way, the projection closes the window near its end; the word stays the reading's.
  expect(accountCapacity([window(0.5, 5)], at(9.5))).toMatchObject({ hasRoom: false, level: 'getting full' });
  expect(accountCapacity([window(0.85, 5)], at(5)).level).toBe('almost full');
});

it('requires a fresh reading for every window once a day has elapsed', () => {
  const weekly = window(0, 12, 168);
  const current = { ...weekly, name: 'other', readAt: at(36) };
  expect(accountCapacity([weekly], new Date(Date.parse(at(36)) - 1).toISOString()).hasRoom).toBe(true);
  expect(accountCapacity([current, weekly], at(36))).toMatchObject({
    hasRoom: false, windows: [{ hasRoom: true }, { hasRoom: false, forecast: null, estimatedUsage: null, reserveLent: false }],
  });
  expect(accountCapacity([{ ...weekly, readAt: at(36) }, current], at(36)).hasRoom).toBe(true);
});

it('uses configured reserves and leaves observations unchanged', () => {
  const windows = [Object.freeze({ ...window(0.91), reserve: 0.1 })];
  expect(accountCapacity(Object.freeze(windows), at(5)).hasRoom).toBe(false);
  expect(accountCapacity([{ ...window(0.99), reserve: 0 }], at(5)).hasRoom).toBe(true);
  expect(windows[0].usage).toBe(0.91);
  expect(accountCapacity([window(0, 0)], at(0)).hasRoom).toBe(true);
});

it('rejects invalid time, usage and window configuration', () => {
  for (const bad of [
    { durationMs: 0 }, { durationMs: Infinity }, { usage: -1 }, { usage: NaN },
    { reserve: 1.1 }, { reserve: -0.1 }, { reserve: NaN }, { resetsAt: 'no' },
    { readAt: 'no' }, { readAt: at(-1) }, { name: '' },
  ]) expect(() => accountCapacity([{ ...window(0.1), ...bad }], at(5))).toThrow();
  expect(() => accountCapacity([window(0.1)], 'no')).toThrow();
  // Some providers report usage beyond the nominal allowance; it stays exhausted.
  expect(accountCapacity([window(1.1)], at(5)).hasRoom).toBe(false);
});
it('does not lend reserve when an exact full-window forecast rounds below one', () => {
  expect(accountCapacity([window(0.5, 1, 2)], at(1 + 59 / 60))).toMatchObject({
    hasRoom: false, windows: [{ reserveLent: false }],
  });
});

it('scores availability as room left over the window left, the worst window deciding, with its edges guarded', async () => {
  const { availability, windowsFor, AVAILABILITY_MAX } = await import('./quota.js');
  // Half the window gone, 30% used: 0.7 room over 0.5 left.
  expect(availability([window(0.3)], at(5))).toMatchObject({ score: 1.4, window: 'ten-hour' });
  // On pace scores 1; ahead of pace below it.
  expect(availability([window(0.5)], at(5)).score).toBeCloseTo(1);
  expect(availability([window(0.8)], at(5)).score).toBeCloseTo(0.4);
  // The worst window decides.
  expect(availability([window(0.1), { ...window(0.45), name: 'week' }], at(5))).toMatchObject({ window: 'week' });
  // Used up or over: 0, never below.
  expect(availability([{ ...window(1, 5), reserve: 0 }], at(5)).score).toBe(0);
  // About to reset: capped, not divided by nearly nothing.
  expect(availability([window(0.5, 9.9999)], at(9.9999)).score).toBe(50);
  expect(availability([window(0, 9.9999)], at(9.9999)).score).toBe(AVAILABILITY_MAX);
  // At or past its reset, a stale reading, or none: no score (no room, as accountCapacity says).
  expect(availability([window(0.1, 9)], at(10)).score).toBeNull();
  expect(availability([window(0.1, 1, 48)], at(26)).score).toBeNull();
  expect(availability([{ ...window(0.1), usage: null, readAt: null }], at(5)).score).toBeNull();
  expect(availability([], at(5))).toMatchObject({ score: null, window: null });
  // The projection is accountCapacity's: an aging reading of 30% at hour 2 is 75% by hour 5.
  expect(availability([window(0.3, 2)], at(5)).score).toBeCloseTo(0.5);
  // Scoped windows bind only their model or series.
  const scoped = [window(0.1), { ...window(0.9), name: 'opus-week', scope: 'opus' }];
  expect(windowsFor(scoped).map(w => w.name)).toEqual(['ten-hour']);
  expect(windowsFor(scoped, { model: 'opus-5', series: 'opus' }).map(w => w.name)).toEqual(['ten-hour', 'opus-week']);
  expect(windowsFor(scoped, { model: 'opus', series: 'other' }).map(w => w.name)).toEqual(['ten-hour', 'opus-week']);
  expect(windowsFor(scoped, { model: 'sonnet-5', series: 'sonnet' }).map(w => w.name)).toEqual(['ten-hour']);
});
