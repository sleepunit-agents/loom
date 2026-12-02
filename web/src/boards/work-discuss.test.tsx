// @vitest-environment happy-dom
/** "Discuss with" on the ticket and project bricks (work-discuss.tsx): shown only when loom names an agent the member
 * may give work about it, it opens the conversation through `work.discuss` and the board hears only `discuss`. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const feed = vi.hoisted(() => vi.fn());
const once = vi.hoisted(() => vi.fn());
vi.mock('../data/graphql', () => ({ useDataQuery: feed, useDataOnce: once }));
import { loadBricks } from './bricks';
import { bench } from './bricks-work.test.helper';

await loadBricks();
const b = bench(feed, 'document');
const went = vi.fn();
beforeEach(() => { b.before(); went.mockReset(); vi.stubGlobal('location', { assign: went, pathname: '/app/boards', search: '' }); });
afterEach(b.after);

const ticket = { id: 't-7', title: 'Mend the gate', status: 'open', assignee: null, assigneeKind: null, goal: 'A gate that shuts.', why: null, doneWhen: null, project: 'garden' };
const project = { name: 'Garden', goal: 'Keep the garden tidy.', lifecycle: 'active', projectMembersByProject: [] };

it('opens the ticket\'s conversation with the agent loom names, and tells the board only discuss', async () => {
  b.answer({ BrickTicket: { ticket }, BrickTicketSessions: { rows: [] }, BrickWorkDiscussion: { workDiscussionAgent: 'art' } });
  Object.assign(b.reply, { value: { thread: 'th:work-1' } });
  await b.draw('ticket', { ticket: 't-7' }, 'primary');
  expect(b.asked('BrickWorkDiscussion')).toEqual({ kind: 'ticket', id: 't-7' });
  await b.press('Discuss with Art');
  expect(b.sent).toHaveBeenCalledWith('/api/work/discuss', { kind: 'ticket', id: 't-7', agent: 'art' });
  expect(b.reported).toHaveBeenCalledWith('discuss', {});
  expect(went).toHaveBeenCalledWith('/app/t/th%3Awork-1');
});

it('offers no Discuss when loom names no agent, and asks nothing in the compact form', async () => {
  b.answer({ BrickTicket: { ticket }, BrickTicketSessions: { rows: [] }, BrickWorkDiscussion: { workDiscussionAgent: null } });
  await b.draw('ticket', { ticket: 't-7' }, 'primary');
  expect(b.labels().some((l) => l.startsWith('Discuss'))).toBe(false);
  feed.mockClear();
  await b.draw('ticket', { ticket: 't-7' }, 'compact');
  expect(feed.mock.calls.filter(([q, , o]) => /BrickWorkDiscussion/.test(q) && !o?.pause)).toEqual([]);
});

it('opens a project\'s conversation the same way, and says so when it could not', async () => {
  b.answer({ BrickProject: { project }, BrickWorkDiscussion: { workDiscussionAgent: 'art' } });
  Object.assign(b.reply, { value: { thread: 'th:work-2' } });
  await b.draw('project', { project: 'garden' }, 'primary');
  expect(b.asked('BrickWorkDiscussion')).toEqual({ kind: 'project', id: 'garden' });
  Object.assign(b.reply, { ok: false, message: 'denied' });
  await b.press('Discuss with Art');
  expect(b.reported).not.toHaveBeenCalled();
  expect(b.all()).toContain('Could not open the conversation. Try again.');
  Object.assign(b.reply, { ok: true, value: { thread: 'th:work-2' } });
  await b.press('Discuss with Art');
  expect(b.sent).toHaveBeenLastCalledWith('/api/work/discuss', { kind: 'project', id: 'garden', agent: 'art' });
  expect(went).toHaveBeenCalledWith('/app/t/th%3Awork-2');
});
