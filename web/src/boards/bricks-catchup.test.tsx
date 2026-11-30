/** The `catchup` brick (docs/specs/boards.md, "The first bricks"): the desktop's Work catch-up across every project the
 * member may read, since the start of today, or of three or seven days, its tickets as chips. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const feed = vi.hoisted(() => vi.fn());
vi.mock('../data/graphql', () => ({ useDataQuery: feed }));
import { bricks, loadBricks } from './bricks';
import { catchupFrom, catchupPeriod, overnightFrom } from './bricks-catchup';
import { bench } from './bricks-work.test.helper';

await loadBricks();

const b = bench(feed);
// Noon on the member's clock: the tickets below moved minutes ago, which is today at any hour of a run.
const now = new Date(2026, 10, 27, 12).getTime();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); b.before(); });
afterEach(async () => { await b.after(); vi.useRealTimers(); });

const ago = (minutes: number) => new Date(now - minutes * 60000).toISOString();
const ticket = (id: string, title: string, minutes: number, over: object = {}) => ({ id, title, changedAt: ago(minutes), createdAt: ago(60 * 24 * 30), startedAt: null, closedAt: null,
  status: 'open', closeReason: null, ask: null, taskCommentsByTask: [], ...over });
const projects = [
  { id: 'garden', name: 'Garden', lifecycle: 'active', tasksByProject: [
    ticket('t-1', 'Fix the gate latch', 10, { status: 'closed', closedAt: ago(10), closeReason: 'done' }),
    ticket('t-2', 'Dig the north bed', 30, { startedAt: ago(30) }),
    ticket('t-3', 'Sow the beans', 50, { taskCommentsByTask: [{ at: ago(50), actor: 'sam', text: 'Broad beans, not runners.' }] }),
    ticket('t-4', 'Net the brassicas', 70, { createdAt: ago(70) }),
  ] },
  { id: 'pond', name: 'Pond', lifecycle: 'active', tasksByProject: [] },
  { id: 'old', name: 'Old', lifecycle: 'removed', tasksByProject: [ticket('t-9', 'Gone', 5)] },
];
const posts = [{ project: 'pond', task: 't-5', title: 'Fit the pump', id: '7', at: ago(20), agent: 'fern', words: 'Pump arrived.' }];
const data = (over: object = {}) => ({ BrickCatchUp: { projects }, BrickCatchUpPosts: { projectActivityHighlights: posts }, ...over });
const chip = (id: string) => ({ brick: 'ticket', params: { ticket: id } });

it('reads from the start of today, of three days or of seven, as the parameter says, and asks both reads with it', async () => {
  b.answer(data());
  for (const since of ['today', '3-days', '7-days'] as const) {
    await b.draw('catchup', { since }, 'side');
    const from = catchupFrom(now, since);
    expect(b.asked('BrickCatchUp')).toEqual({ since: from });
    expect(b.asked('BrickCatchUpPosts')).toEqual({ since: from });
    const start = new Date(from);
    expect([start.getHours(), start.getMinutes(), start.getSeconds()]).toEqual([0, 0, 0]);
  }
  const days = (since: string) => Math.round((new Date().setHours(0, 0, 0, 0) - Date.parse(catchupFrom(now, since as 'today'))) / 86400000);
  expect([days('today'), days('3-days'), days('7-days')]).toEqual([0, 2, 6]);
  // An unknown word in the parameter is today's.
  await b.draw('catchup', { since: 'later' }, 'side');
  expect(b.asked('BrickCatchUp')).toEqual({ since: catchupFrom(now, 'today') });
  expect(bricks.catchup.title({ since: 'today' })).toBe('Catch-up');
  expect(bricks.catchup.sub({ since: '3-days' })).toBe('3 days');
});

it('lists every project\'s moved tickets newest first as chips, with what moved each, an agent\'s update with its agent', async () => {
  b.answer(data());
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(b.placed()).toEqual([
    { brick: 'catchup', params: { since: 'overnight' } }, { brick: 'catchup', params: { since: '3-days' } }, { brick: 'catchup', params: { since: '7-days' } },
    chip('t-1'), chip('t-2'), chip('t-3'), { brick: 'project', params: { project: 'garden' } },
    chip('t-5'), { brick: 'agent', params: { agent: 'fern' } }, { brick: 'project', params: { project: 'pond' } },
  ]);
  for (const shown of ['5 tickets moved today', 'Garden', 'Completed', 'Work started', 'sam · Broad beans, not runners.', 'Pond', 'Pump arrived.', 'More moved in Garden'])
    expect(b.all(), shown).toContain(shown);
  // A removed project is left out, as on the desktop; the fourth of a project waits behind its project's chip.
  for (const hidden of ['Gone', 'Net the brassicas']) expect(b.all(), hidden).not.toContain(hidden);
  expect(b.controls()).toEqual([]);
  await b.draw('catchup', { since: 'today' }, 'side');
  expect(b.placed().filter((p) => p.brick === 'ticket')).toEqual([chip('t-1'), chip('t-5'), chip('t-2'), chip('t-3'), chip('t-4')]);
  expect(b.all()).toContain('Garden · Completed');
  await b.draw('catchup', { since: 'today' }, 'compact');
  b.oneLine();
  expect(b.all()).toBe('5 tickets moved today in 2 projects');
});

it('says each choice of time in its own words, and offers the other two as chips', async () => {
  b.answer(data());
  await b.draw('catchup', { since: '3-days' }, 'compact');
  expect(b.all()).toBe('5 tickets moved in 3 days in 2 projects');
  await b.draw('catchup', { since: '7-days' }, 'primary');
  expect(b.all()).toContain('5 tickets moved in 7 days');
  expect(b.placed().filter((p) => p.brick === 'catchup')).toEqual([{ brick: 'catchup', params: { since: 'today' } }, { brick: 'catchup', params: { since: 'overnight' } }, { brick: 'catchup', params: { since: '3-days' } }]);
});

it('says so when nothing moved, while it loads, when it is unavailable, and shows the tickets when only the updates fail', async () => {
  b.answer(data({ BrickCatchUp: { projects: [{ ...projects[1] }] }, BrickCatchUpPosts: { projectActivityHighlights: [] } }));
  await b.draw('catchup', { since: 'today' }, 'side');
  expect(b.all()).toBe('No ticket you can read has changed today.');
  await b.draw('catchup', { since: '7-days' }, 'compact');
  expect(b.all()).toBe('Nothing moved in 7 days');
  b.answer(data({ BrickCatchUp: undefined }));
  await b.draw('catchup', { since: 'today' }, 'side');
  expect(b.all()).toBe('Loading…');
  b.answer(data({ BrickCatchUp: { projects: null } }));
  await b.draw('catchup', { since: 'today' }, 'side');
  expect(b.all()).toBe('The catch-up is unavailable.');
  b.answer(data({ BrickCatchUpPosts: { projectActivityHighlights: null } }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(b.all()).toContain('Agent updates are unavailable.');
  expect(b.all()).toContain('4 tickets moved today');
  expect(b.all()).not.toContain('Pump arrived.');
});

const numbers = (over: object = {}, since = catchupFrom(now, 'today')) => ({ catchupNumbers: { since, pullsOpened: 4, pullsMerged: 7, reviews: 24, reviewsClear: 18, reviewsBlocking: 5, reviewsNone: 1, rulings: 3, rulingsShip: 2, rulingsFix: 1,
  sessions: 12, sessionsDone: 10, sessionsFailed: 1, sessionsStopped: 0, sessionsRunning: 1, ticketsClosed: 9, approvalsAnswered: 6, approvalsPending: 2, ...over } });
const quiet = (since?: string) => numbers({ pullsOpened: 0, pullsMerged: 0, reviews: 0, reviewsClear: 0, reviewsBlocking: 0, reviewsNone: 0, rulings: 0, rulingsShip: 0, rulingsFix: 0,
  sessions: 0, sessionsDone: 0, sessionsFailed: 0, sessionsRunning: 0, ticketsClosed: 0, approvalsAnswered: 0, approvalsPending: 0 }, since);
const zeros = quiet();
const tiles = () => b.root().findAll((n) => typeof n.props.className === 'string' && n.props.className.split(' ').includes('board-tile')).map(b.said);

it('leads the big form with the period\'s numbers as tiles, the period said, the approvals tiles placing the approvals brick', async () => {
  b.answer(data({ BrickCatchUpNumbers: numbers() }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(b.asked('BrickCatchUpNumbers')).toEqual({ since: catchupFrom(now, 'today') });
  expect(tiles()).toEqual(['7PRs merged4 opened', '24review rounds18 clear · 5 blocking · 1 no verdict', '3referee rulings2 ship · 1 fix', '12sessions10 done · 1 failed · 1 running',
    '9tickets closed', '6approvals answered', '2approvals waiting']);
  expect(b.all()).toContain(catchupPeriod(catchupFrom(now, 'today'), now).replace(/^s/, 'S'));
  expect(b.root().findAll((n) => n.props['aria-label'] === `Numbers ${catchupPeriod(catchupFrom(now, 'today'), now)}`)).toHaveLength(1);
  expect(b.placed().filter((p) => p.brick === 'approvals')).toEqual([{ brick: 'approvals', params: { state: 'answered' } }, { brick: 'approvals', params: { state: 'pending' } }]);
  // One of each, in the singular.
  b.answer(data({ BrickCatchUpNumbers: numbers({ pullsMerged: 1, reviews: 1, reviewsClear: 1, reviewsBlocking: 0, reviewsNone: 0, rulings: 1, rulingsShip: 0, rulingsFix: 1,
    sessions: 1, sessionsDone: 0, sessionsFailed: 0, sessionsRunning: 0, sessionsStopped: 1, ticketsClosed: 1, approvalsAnswered: 1, approvalsPending: 1 }) }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(tiles()).toEqual(['1PR merged4 opened', '1review round1 clear', '1referee ruling1 fix', '1session1 stopped', '1ticket closed', '1approval answered', '1approval waiting']);
});

it('says a quiet night when nothing happened, still showing what waits or runs, and a quiet stretch for longer', async () => {
  b.answer(data({ BrickCatchUpNumbers: zeros }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(b.all()).toContain('Quiet night — nothing happened');
  expect(tiles()).toEqual([]);
  b.answer(data({ BrickCatchUpNumbers: { catchupNumbers: { ...zeros.catchupNumbers, approvalsPending: 2, sessions: 1, sessionsRunning: 1 } } }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(b.all()).toContain('Quiet night — nothing happened');
  expect(tiles()).toEqual(['1session1 running', '2approvals waiting']);
  b.answer(data({ BrickCatchUpNumbers: quiet(catchupFrom(now, '7-days')) }));
  await b.draw('catchup', { since: '7-days' }, 'primary');
  expect(b.all()).toContain('Quiet — nothing happened in 7 days');
});

it('draws nothing for the numbers while they load, a line when they fail, and reads them in the big form only', async () => {
  b.answer(data({ BrickCatchUpNumbers: undefined }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(tiles()).toEqual([]);
  expect(b.all()).toContain('5 tickets moved today');
  expect(b.all()).not.toContain('Loading');
  b.answer(data({ BrickCatchUpNumbers: { catchupNumbers: null } }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(b.all()).toContain('The numbers are unavailable.');
  expect(b.all()).toContain('5 tickets moved today');
  b.answer(data({ BrickCatchUpNumbers: numbers() }));
  for (const form of ['side', 'compact'] as const) {
    feed.mockClear();
    await b.draw('catchup', { since: 'today' }, form);
    expect(feed.mock.calls.filter(([q]) => /^query BrickCatchUpNumbers/.test(q)).every(([, , o]) => o?.pause === true)).toBe(true);
    expect(tiles()).toEqual([]);
  }
});

it('says the period from the reader\'s clock: today, yesterday, or the day', () => {
  const at = (d: number, h: number) => new Date(2026, 10, d, h).toISOString();
  const six = new Date(2026, 10, 26, 18).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const midnight = new Date(2026, 10, 27).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  expect(catchupPeriod(at(27, 0), now)).toBe(`since ${midnight} today`);
  expect(catchupPeriod(at(26, 18), now)).toBe(`since ${six} yesterday`);
  expect(catchupPeriod(at(21, 0), now)).toBe(`since ${midnight} ${new Date(2026, 10, 21).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}`);
});

it('overnight is from the latest 6:00 PM on the household\'s clock at or before an hour ago', () => {
  const from = (now: string, zone: string) => overnightFrom(Date.parse(now), zone);
  // UTC: 7 AM and 6:30 PM are 6 PM yesterday; 7 PM sharp and 8 PM are 6 PM today; a millisecond before 7 PM is yesterday's.
  expect(from('2026-11-30T07:00:00.000Z', 'UTC')).toBe('2026-11-29T18:00:00.000Z');
  expect(from('2026-11-30T18:30:00.000Z', 'UTC')).toBe('2026-11-29T18:00:00.000Z');
  expect(from('2026-11-30T18:59:59.999Z', 'UTC')).toBe('2026-11-29T18:00:00.000Z');
  expect(from('2026-11-30T19:00:00.000Z', 'UTC')).toBe('2026-11-30T18:00:00.000Z');
  expect(from('2026-11-30T20:00:00.000Z', 'UTC')).toBe('2026-11-30T18:00:00.000Z');
  // Just after midnight it is still yesterday's 6 PM.
  expect(from('2026-12-01T00:30:00.000Z', 'UTC')).toBe('2026-11-30T18:00:00.000Z');
  // New York: 7 AM local (EST) is 6 PM yesterday local, over a month's end too.
  expect(from('2026-11-30T12:00:00.000Z', 'America/New_York')).toBe('2026-11-29T23:00:00.000Z');
  expect(from('2026-12-01T12:00:00.000Z', 'America/New_York')).toBe('2026-11-30T23:00:00.000Z');
  // 8 PM local is 6 PM today local, though it is the next day in UTC.
  expect(from('2026-12-01T01:00:00.000Z', 'America/New_York')).toBe('2026-11-30T23:00:00.000Z');
  // Across the clocks changing (2 AM on Sunday 8 March and Sunday 1 November 2026), the change between 6 PM and now:
  // 6 PM the evening before is on the old offset, now on the new one.
  expect(from('2026-03-08T11:00:00.000Z', 'America/New_York')).toBe('2026-03-07T23:00:00.000Z'); // 7 AM EDT → 6 PM EST
  expect(from('2026-11-01T12:00:00.000Z', 'America/New_York')).toBe('2026-10-31T22:00:00.000Z'); // 7 AM EST → 6 PM EDT
  // And the evening of the change itself is on the new offset.
  expect(from('2026-03-09T00:00:00.000Z', 'America/New_York')).toBe('2026-03-08T22:00:00.000Z');
  expect(from('2026-11-02T01:00:00.000Z', 'America/New_York')).toBe('2026-11-01T23:00:00.000Z');
  // A half-hour zone: 7 AM in Kolkata is 6 PM yesterday there.
  expect(from('2026-11-30T01:30:00.000Z', 'Asia/Kolkata')).toBe('2026-11-29T12:30:00.000Z');
  expect(catchupPeriod('2026-11-29T23:00:00.000Z', Date.parse('2026-11-30T12:00:00.000Z'), 'America/New_York'))
    .toBe(`since ${new Date('2026-11-29T23:00:00.000Z').toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })} yesterday`);
});

it('reads the household\'s zone for overnight first, asks nothing until it is known, and falls back to the reader\'s clock', async () => {
  b.answer(data({ BrickCatchUpNumbers: numbers({}, overnightFrom(now, 'America/New_York')), BrickCatchUpZone: { tempoTimezone: 'America/New_York' } }));
  await b.draw('catchup', { since: 'overnight' }, 'primary');
  const from = overnightFrom(now, 'America/New_York');
  for (const read of ['BrickCatchUp', 'BrickCatchUpPosts', 'BrickCatchUpNumbers']) expect(b.asked(read), read).toEqual({ since: from });
  expect(b.all()).toContain('5 tickets moved overnight');
  expect(b.all()).toContain(catchupPeriod(from, now, 'America/New_York').replace(/^s/, 'S'));
  expect(bricks.catchup.sub({ since: 'overnight' })).toBe('overnight');
  b.answer(data({ BrickCatchUpNumbers: quiet(overnightFrom(now, 'UTC')), BrickCatchUpZone: { tempoTimezone: 'UTC' } }));
  await b.draw('catchup', { since: 'overnight' }, 'primary');
  expect(b.all()).toContain('Quiet night — nothing happened');
  // While the zone is read, the other reads wait, paused.
  b.answer(data({ BrickCatchUpZone: undefined }));
  feed.mockClear();
  await b.draw('catchup', { since: 'overnight' }, 'side');
  expect(b.all()).toBe('Loading…');
  expect(feed.mock.calls.filter(([q]) => /^query BrickCatchUp(Posts|Numbers)?\(/.test(q)).every(([, , o]) => o?.pause === true)).toBe(true);
  // No zone: the reader's own clock.
  b.answer(data({ BrickCatchUpZone: { tempoTimezone: null } }));
  await b.draw('catchup', { since: 'overnight' }, 'side');
  expect(b.asked('BrickCatchUp')).toEqual({ since: overnightFrom(now) });
  // The other times never ask for the zone.
  feed.mockClear();
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(feed.mock.calls.filter(([q]) => /^query BrickCatchUpZone/.test(q)).every(([, , o]) => o?.pause === true)).toBe(true);
});

it('never draws one period\'s numbers under another\'s: switched with the new answer pending, it waits for it', async () => {
  b.answer(data({ BrickCatchUpNumbers: numbers() }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(tiles()[0]).toBe('7PRs merged4 opened');
  // Switched to seven days: the read still holds today's answer, live, as `keep` leaves it while the new one is fetched.
  await b.redraw('catchup', { since: '7-days' }, 'primary');
  expect(b.asked('BrickCatchUpNumbers')).toEqual({ since: catchupFrom(now, '7-days') });
  expect(tiles()).toEqual([]);
  expect(b.all()).not.toContain('PRs merged');
  expect(b.all()).not.toContain('The numbers are unavailable.');
  expect(b.all()).toContain('5 tickets moved in 7 days');
  // The seven days' answer arrives, and is drawn.
  b.answer(data({ BrickCatchUpNumbers: numbers({ pullsMerged: 30 }, catchupFrom(now, '7-days')) }));
  await b.redraw('catchup', { since: '7-days' }, 'primary');
  expect(tiles()[0]).toBe('30PRs merged4 opened');
});

it('never draws counts from the reader\'s clock under the household\'s once the household\'s zone is read', async () => {
  // The zone cannot be read: the reader's own clock, and its answer is drawn.
  const own = overnightFrom(now), household = overnightFrom(now, 'Asia/Kolkata');
  expect(own).not.toBe(household);
  b.answer(data({ BrickCatchUpNumbers: numbers({}, own), BrickCatchUpZone: { tempoTimezone: null } }));
  await b.draw('catchup', { since: 'overnight' }, 'primary');
  expect(tiles()[0]).toBe('7PRs merged4 opened');
  // The zone is read now: the read still holds the reader's-clock answer, which is not drawn under the household's period.
  b.answer(data({ BrickCatchUpNumbers: numbers({}, own), BrickCatchUpZone: { tempoTimezone: 'Asia/Kolkata' } }));
  await b.redraw('catchup', { since: 'overnight' }, 'primary');
  expect(b.asked('BrickCatchUpNumbers')).toEqual({ since: household });
  expect(tiles()).toEqual([]);
  b.answer(data({ BrickCatchUpNumbers: numbers({ pullsMerged: 2 }, household), BrickCatchUpZone: { tempoTimezone: 'Asia/Kolkata' } }));
  await b.redraw('catchup', { since: 'overnight' }, 'primary');
  expect(tiles()[0]).toBe('2PRs merged4 opened');
});

it('works the period out again when it changes: Overnight chosen at 7:10 PM on a brick drawn at 6:50 PM is from 6 PM today', async () => {
  const at = (h: number, m: number) => new Date(2026, 10, 27, h, m).getTime();
  vi.setSystemTime(at(18, 50));
  b.answer(data({ BrickCatchUpZone: { tempoTimezone: null } }));
  await b.draw('catchup', { since: 'today' }, 'primary');
  expect(b.asked('BrickCatchUp')).toEqual({ since: catchupFrom(at(18, 50), 'today') });
  // Twenty minutes on, the member chooses Overnight: from 6 PM today, by the clock now, not yesterday's by the clock then.
  vi.setSystemTime(at(19, 10));
  await b.redraw('catchup', { since: 'overnight' }, 'primary');
  expect(overnightFrom(at(18, 50))).toBe(new Date(2026, 10, 26, 18).toISOString());
  expect(b.asked('BrickCatchUp')).toEqual({ since: new Date(2026, 10, 27, 18).toISOString() });
  expect(b.asked('BrickCatchUpNumbers')).toEqual({ since: new Date(2026, 10, 27, 18).toISOString() });
});
