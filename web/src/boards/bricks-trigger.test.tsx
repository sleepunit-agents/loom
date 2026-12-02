/** The `trigger` brick (docs/specs/boards.md, "The first bricks"): one trigger as the desktop's reader shows it,
 * and its buttons through the desktop's own calls to /api/tempo. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const feed = vi.hoisted(() => vi.fn());
vi.mock('../data/graphql', () => ({ useDataQuery: feed }));
import { bricks, loadBricks } from './bricks';
import { bench } from './bricks-work.test.helper';
import { journalDetailsQuery, programDetailsQuery, tempoCardQuery, triggerHistoryQuery } from '../pieces/tempo/query';
import { at, trigger } from './tempo.test.helper';

await loadBricks();
const b = bench(feed);
beforeEach(() => { b.before(); b.reply.value = { saved: true }; });
afterEach(b.after);

const run = (event: number, state: string, conversation: string | null) => ({ event, kind: 'mail', at: '2026-11-27T07:17:00.000Z',
  job: { state, startedAt: '2026-11-27T07:17:01.000Z', endedAt: '2026-11-27T07:18:06.000Z' }, usage: null,
  conversation: conversation ? { id: conversation, venue: 'wake', place: 'x' } : null });
const history = (runs: unknown[] = [run(5, 'done', 'cv-water-1')]) => ({ tempoRecentRuns: runs, triggerLog: [
  { seq: 5, trigger: 'tr-water', at: '2026-11-27T07:17:00.000Z', event: 'fired', note: 'time:1' },
  { seq: 1, trigger: 'tr-water', at: '2026-11-14T00:00:00.000Z', event: 'set', note: '' },
] });
const data = (fields: object = {}, over: object = {}) => ({
  TempoCard: { tempoTimezone: 'UTC', triggers: [trigger('tr-water', { project: 'garden', ...fields })], agentPauses: [] },
  TriggerHistory: history(), ProgramDetails: { tempoProgram: null },
  JournalDetails: { tempoJournal: { lessons: 'The hose leaks.', state: '', stateChangedAt: null } }, ...over,
});
const draw = (form: 'primary' | 'side' | 'compact' = 'primary') => b.draw('trigger', { trigger: 'tr-water' }, form);

it('shows one trigger in full from the desktop\'s reads: when it fires, its words, lifespan, target, runs, lessons and history', async () => {
  b.answer(data());
  await draw('primary');
  for (const query of [tempoCardQuery, triggerHistoryQuery, programDetailsQuery, journalDetailsQuery]) expect(feed.mock.calls.some(([asked, variables, options]) => asked === query && variables.id === 'tr-water' && !options?.pause), query).toBe(true);
  const all = b.all();
  expect(all).toContain('Morning water');
  expect(all).toContain('StandingWakes an agent · time · until-stopped · standing');
  expect(all).toContain('When07:17 · weekdays');
  expect(all).toContain(`Due${at('2026-11-28T07:17:00.000Z')}`);
  // The household's zone is said once, quietly, beside the schedule it belongs to.
  expect(all).toContain('When07:17 · weekdays UTC');
  expect(all).toContain('Set byAgent · Art');
  expect(all).toContain('TargetAn item in art\'s inbox');
  expect(all).toContain('Requested modelAgent default');
  expect(all).toContain('LessonsThe hose leaks.');
  expect(all).toContain('WordsWater the beds');
  // A run is a row whose words place its session, with when it ran at the row's end.
  expect(all).toContain(`Agent wake · done · 1 min 5 s${at('2026-11-27T07:17:00.000Z')}`);
  expect(all).toContain(`set${at('2026-11-14T00:00:00.000Z')}`);
  expect(b.placed()).toEqual(expect.arrayContaining([{ brick: 'agent', params: { agent: 'art' } }, { brick: 'tempo', params: { agent: 'art' } },
    { brick: 'project', params: { project: 'garden' } }, { brick: 'session', params: { session: 'cv-water-1' } }]));
  expect(b.fields()).toEqual([]);
  expect(bricks.trigger.title({ trigger: 'tr-water' })).toBe('Trigger');
});

it('draws the small form without the program, the journal and the history, and folds to one line with no controls', async () => {
  b.answer(data());
  await draw('side');
  // The side form is where it stands and when it fires, with its two main controls; the rest is in the big form.
  expect(b.all()).toContain('When07:17 · weekdays');
  expect(b.all()).not.toContain('WordsWater the beds');
  expect(b.all()).not.toContain('Lessons');
  expect(b.all()).not.toContain('Recent history');
  expect(b.labels()).toEqual(['Run now…', 'Stop…']);
  await draw('compact');
  b.oneLine();
  expect(b.all()).toBe(`Standing Morning water · next ${at('2026-11-28T07:17:00.000Z')}`);
  expect(b.controls()).toEqual([]);
});

it('runs it now and stops it only after asking, with the desktop\'s input, and tells the board nothing typed', async () => {
  b.answer(data());
  await draw('primary');
  expect(b.labels()).toEqual(['Run now…', 'Stop…', 'Pause agent', 'Edit…']);
  await b.press('Run now…');
  expect(b.sent).not.toHaveBeenCalled();
  expect(b.labels()).toEqual(['Run it now', 'Not now']);
  await b.press('Not now');
  expect(b.sent).not.toHaveBeenCalled();
  await b.press('Run now…');
  await b.press('Run it now');
  expect(b.sent.mock.calls).toEqual([['/api/tempo/runNow', { id: 'tr-water' }]]);
  expect(b.reported.mock.calls).toEqual([['runNow', {}]]);
  b.sent.mockReset(); b.reported.mockReset();
  await b.press('Stop…');
  expect(b.sent).not.toHaveBeenCalled();
  expect(b.labels()).toEqual(['Stop this trigger', 'Keep it']);
  await b.press('Stop this trigger');
  expect(b.sent.mock.calls).toEqual([['/api/tempo/stop', { id: 'tr-water' }]]);
  expect(b.reported.mock.calls).toEqual([['stop', {}]]);
});

it('pauses and resumes the trigger\'s agent, and starts a stopped standing trigger', async () => {
  b.answer(data());
  await draw('primary');
  await b.press('Pause agent');
  expect(b.sent.mock.calls).toEqual([['/api/tempo/pause', { agent: 'art' }]]);
  expect(b.reported.mock.calls).toEqual([['pause', {}]]);
  b.sent.mockReset(); b.reported.mockReset();
  b.answer(data({ state: 'held' }, { TempoCard: { tempoTimezone: 'UTC', triggers: [trigger('tr-water', { state: 'held' })], agentPauses: [{ agent: 'art', since: '2026-11-27T10:00:00.000Z' }] } }));
  await draw('primary');
  expect(b.all()).toContain('Held · agent paused');
  expect(b.button('Run now…')!.props.disabled).toBe(true);
  await b.press('Resume agent');
  expect(b.sent.mock.calls).toEqual([['/api/tempo/resume', { agent: 'art' }]]);
  expect(b.reported.mock.calls).toEqual([['resume', {}]]);
  b.sent.mockReset(); b.reported.mockReset();
  b.answer(data({ state: 'stopped', enabled: false, nextDueAt: null }));
  await draw('primary');
  expect(b.labels()).toEqual(['Start', 'Pause agent']);
  await b.press('Start');
  expect(b.sent.mock.calls).toEqual([['/api/tempo/start', { id: 'tr-water' }]]);
  expect(b.reported.mock.calls).toEqual([['start', {}]]);
  // A schedule that was removed, and a wait that was for once, cannot be started again.
  b.answer(data({ state: 'stopped', enabled: false, scheduleRemovedAt: '2026-11-27T00:00:00.000Z' }));
  await draw('primary');
  expect(b.labels()).toEqual(['Pause agent']);
  b.answer(data({ lifespan: 'once' }));
  await draw('primary');
  expect(b.labels()).toEqual(['Run now…', 'Cancel…', 'Pause agent', 'Edit…']);
});

it('edits a clock trigger\'s times, days and words in place by tempo.edit, sending only what changed, and tells the board `edit` and nothing typed', async () => {
  b.answer(data());
  await draw('primary');
  await b.press('Edit…');
  expect(b.field('Time (UTC)')!.props.value).toBe('07:17');
  expect(b.field('Days')!.props.value).toBe('weekdays');
  expect(b.field('Words')!.props.value).toBe('Water the beds');
  // Nothing changed: nothing to save.
  expect(b.button('Save changes')!.props.disabled).toBe(true);
  await b.type('Time (UTC)', ' 06:45 ');
  await b.type('Days', '');
  await b.submit('Edit trigger');
  expect(b.sent.mock.calls).toEqual([['/api/tempo/edit', { id: 'tr-water', times: '06:45', days: null }]]);
  expect(b.reported.mock.calls).toEqual([['edit', {}]]);
  expect(b.all()).toContain('Saved.');
  // An edit that waits on an owner says so, and is told to the board as an edit asked for.
  b.sent.mockReset(); b.reported.mockReset(); b.reply.value = { saved: false, waits: 'Waiting for an owner to allow this change.' };
  await b.press('Edit…');
  await b.type('Words', 'Water the beds and the pots');
  await b.submit('Edit trigger');
  expect(b.sent.mock.calls).toEqual([['/api/tempo/edit', { id: 'tr-water', instructions: 'Water the beds and the pots' }]]);
  expect(b.all()).toContain('Waiting for an owner to allow this change.');
  // A refusal changes nothing on the board and says so in place.
  b.sent.mockReset(); b.reported.mockReset(); b.reply.ok = false;
  await b.press('Edit…');
  await b.type('Time (UTC)', '09:00');
  await b.submit('Edit trigger');
  expect(b.reported).not.toHaveBeenCalled();
  expect(b.all()).toContain('Tempo could not save that change. Try again.');
});

it('offers no editor for a trigger that waits on an answer, a job or a pull request, even one with words of its own', async () => {
  for (const sourceKind of ['answer', 'job', 'pull-request'] as const) {
    b.answer(data({ sourceKind, times: null, days: null, watches: 'cv-1', instructions: 'Say what came back' }));
    await draw('primary');
    expect(b.labels(), sourceKind).not.toContain('Edit…');
  }
});

it('judges an edit against the trigger as it stood when the editor opened: a time someone changed meanwhile is not sent back', async () => {
  b.answer(data());
  await draw('primary');
  await b.press('Edit…');
  // Someone else moves it to 09:00 while the editor is open; the brick reads it again.
  b.answer(data({ times: '09:00' }));
  await b.redraw('trigger', { trigger: 'tr-water' }, 'primary');
  expect(b.all()).toContain('09:00');
  await b.type('Words', 'Water the beds and the pots');
  await b.submit('Edit trigger');
  expect(b.sent.mock.calls).toEqual([['/api/tempo/edit', { id: 'tr-water', instructions: 'Water the beds and the pots' }]]);
});

it('tells the board nothing when Tempo refuses, and says so', async () => {
  b.answer(data());
  await draw('side');
  b.reply.ok = false;
  await b.press('Stop…');
  await b.press('Stop this trigger');
  expect(b.sent).toHaveBeenCalledTimes(1);
  expect(b.reported).not.toHaveBeenCalled();
  expect(b.alert()).toBe('Tempo could not complete that action. Try again.');
});

it('flags itself when a run fails after the page read it, and not for a failure already there or runs arriving', async () => {
  b.answer(data({}, { TriggerHistory: history([run(5, 'failed', null)]) }));
  await draw('side');
  expect(b.all()).toContain('Its last firing failed.');
  await b.redraw('trigger', { trigger: 'tr-water' }, 'side');
  expect(b.raised).not.toHaveBeenCalled();
  b.answer(data({}, { TriggerHistory: undefined }));
  await draw('side');
  b.answer(data());
  await b.redraw('trigger', { trigger: 'tr-water' }, 'side');
  expect(b.raised).not.toHaveBeenCalled();
  b.answer(data({}, { TriggerHistory: history([run(6, 'lost', null), run(5, 'done', null)]) }));
  await b.redraw('trigger', { trigger: 'tr-water' }, 'side');
  expect(b.raised.mock.calls).toEqual([['Failed']]);
});

it('is unavailable for a trigger the member may not see or when Tempo cannot be read, and loading until it answers', async () => {
  for (const form of ['primary', 'side', 'compact'] as const) {
    b.answer(data({}, { TempoCard: { tempoTimezone: 'UTC', triggers: [], agentPauses: [] } }));
    await draw(form);
    expect(b.all(), form).toBe('This trigger is unavailable.');
    expect(b.controls()).toEqual([]);
    feed.mockImplementation(() => ({ status: 'denied' }));
    await draw(form);
    expect(b.all(), form).toBe('This trigger is unavailable.');
    b.answer({ TempoCard: undefined });
    await draw(form);
    expect(b.all(), form).toBe('Loading…');
  }
});
