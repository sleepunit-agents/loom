/** Gallery fixtures for the `tickets` brick (development only; ../scenes.ts): the household's tickets across its
 * projects, a state at a time. The same household as ./work.ts: garden is in use, pond is retired. */
import type { Answer, BrickScenes } from '../scenes';
import { ago } from './time';

const row = (id: string, title: string, over: Record<string, unknown> = {}) => ({ id, title, status: 'open', closeReason: null, priority: 2, project: 'garden', projectRow: { name: 'Garden' },
  assigneeKind: null, assignee: null, isReady: true, isShelved: false, ...over });
const ready = [
  row('t-12', 'Replace the pump filter', { priority: 0 }),
  row('t-13', 'Test the soil pH in every bed and write the numbers into the garden notes', { priority: 1 }),
  row('t-7', 'Mulch the fruit trees'),
  row('t-10', 'Net the brassicas against pigeons'),
  row('t-14', 'Prune the old apple'),
  row('t-53', 'Borrow a ladder', { project: null, projectRow: null }),
  row('t-16', 'Clear the bindweed from behind the greenhouse', { project: 'greenhouse', projectRow: { name: 'Greenhouse' } }),
  row('t-17', 'Sow the broad beans', { priority: 3 }),
];
const working = [
  row('t-3', 'Work out why the drip line on the south fence loses pressure after the third emitter, and replace whatever is clogged', { status: 'in_progress', isReady: false, assigneeKind: 'agent', assignee: 'moss' }),
  row('t-1', 'Raise the north bed and line it before the first frost', { status: 'in_progress', isReady: false, assigneeKind: 'agent', assignee: 'fern' }),
  row('t-52', 'Find out whether the council still collects green waste in January', { status: 'in_progress', isReady: false, project: null, projectRow: null, assigneeKind: 'member', assignee: 'alex' }),
];
const shelved = [
  row('t-30', 'Old orchard plan', { project: 'pond', projectRow: { name: 'Pond' }, isShelved: true, isReady: false }),
  row('t-31', 'Fit the pond pump timer', { status: 'in_progress', project: 'pond', projectRow: { name: 'Pond' }, isShelved: true, isReady: false, assigneeKind: 'agent', assignee: 'moss' }),
];
const every = [working[0], row('t-8', 'Fix the gate latch', { status: 'closed', closeReason: 'done', isReady: false }), ...ready.slice(0, 3), shelved[0], row('t-54', 'Return the hired rotavator', { status: 'closed', closeReason: 'cancelled', isReady: false, project: null, projectRow: null }), ...working.slice(1), ...ready.slice(3)];
const pages = (rows: unknown[]) => ({ rows: Array.from({ length: 31 }, (_, i) => ({ ...(rows[i % rows.length] as object), id: `t-${300 + i}` })) });
const data = (over: Record<string, Answer> = {}): Record<string, Answer> => ({
  BrickTicketsRetired: { retired: [{ id: 'garden', lifecycle: 'active' }, { id: 'pond', lifecycle: 'retired' }] }, BrickTicketsReady: { rows: ready }, BrickTicketsAll: { rows: every },
  BrickTicketsOpen: (v: Record<string, unknown>) => ({ rows: JSON.stringify(v.where).includes('"inArray"') ? shelved : working }), ...over,
});

// ── catchup: the same household's moves today, as the desktop's catch-up reads them ─────────────────────────────
const moved = (id: string, title: string, minutes: number, over: Record<string, unknown> = {}) => ({ id, title, changedAt: ago(minutes), createdAt: ago(60 * 24 * 20),
  startedAt: null, closedAt: null, status: 'open', closeReason: null, ask: null, taskCommentsByTask: [], ...over });
const catchupProjects = [
  { id: 'garden', name: 'Garden', lifecycle: 'active', tasksByProject: [
    moved('t-8', 'Fix the gate latch', 12, { status: 'closed', closedAt: ago(12), closeReason: 'done' }),
    moved('t-3', 'Work out why the drip line on the south fence loses pressure after the third emitter, and replace whatever is clogged', 40, { status: 'in_progress', startedAt: ago(40) }),
    moved('t-13', 'Test the soil pH in every bed and write the numbers into the garden notes', 95, { taskCommentsByTask: [{ at: ago(95), actor: 'sam', text: 'Kit is in the shed; the east beds first.' }] }),
    moved('t-7', 'Mulch the fruit trees', 180, { createdAt: ago(180) }),
  ] },
  { id: 'greenhouse', name: 'Greenhouse', lifecycle: 'active', tasksByProject: [moved('t-16', 'Clear the bindweed from behind the greenhouse', 220, { ask: 'Burn it or bag it?' })] },
  { id: 'pond', name: 'Pond', lifecycle: 'retired', tasksByProject: [] },
];
const catchupPosts = [
  { project: 'pond', task: 't-31', title: 'Fit the pond pump timer', id: '41', at: ago(25), agent: 'moss', words: 'The timer is in; it runs the pump from six to nine. I will check the float switch tomorrow before closing this.' },
  { project: 'garden', task: 't-12', title: 'Replace the pump filter', id: '39', at: ago(70), agent: 'fern', words: 'Ordered the 40 mm filter; it arrives Thursday.' },
];
const catchupNumbers = { pullsOpened: 4, pullsMerged: 7, reviews: 24, reviewsClear: 18, reviewsBlocking: 5, reviewsNone: 1, rulings: 3, rulingsShip: 2, rulingsFix: 1,
  sessions: 12, sessionsDone: 10, sessionsFailed: 1, sessionsStopped: 0, sessionsRunning: 1, ticketsClosed: 9, approvalsAnswered: 6, approvalsPending: 2 };
const quietNumbers = Object.fromEntries(Object.keys(catchupNumbers).map((k) => [k, 0]));
const catchup = (over: Record<string, Answer> = {}): Record<string, Answer> => ({ BrickCatchUp: { projects: catchupProjects }, BrickCatchUpPosts: { projectActivityHighlights: catchupPosts },
  // The counts are for the period asked: the brick draws no answer for another.
  BrickCatchUpNumbers: (v: Record<string, unknown>) => ({ catchupNumbers: { ...catchupNumbers, since: v.since } }), ...over });

export const scenes: BrickScenes[] = [
  { brick: 'tickets', scenes: [
    { name: 'default', params: { state: 'ready' }, data: data() },
    { name: 'in-progress', params: { state: 'in-progress' }, data: data() },
    { name: 'shelved', params: { state: 'shelved' }, only: ['primary', 'side'], data: data() },
    { name: 'all', params: { state: 'all' }, data: data() },
    { name: 'more', params: { state: 'ready' }, only: ['primary', 'compact'], data: data({ BrickTicketsReady: pages(ready) }) },
    { name: 'empty', params: { state: 'ready' }, data: data({ BrickTicketsReady: { rows: [] } }) },
    { name: 'none-retired', params: { state: 'shelved' }, only: ['side'], data: data({ BrickTicketsRetired: { retired: [{ id: 'garden', lifecycle: 'active' }] } }) },
    { name: 'unavailable', params: { state: 'ready' }, only: ['side', 'primary'], data: data({ BrickTicketsReady: 'offline' }) },
    { name: 'loading', params: { state: 'ready' }, only: ['side'], data: data({ BrickTicketsReady: 'loading' }) },
  ] },
  { brick: 'catchup', scenes: [
    { name: 'default', params: { since: 'today' }, data: catchup() },
    { name: 'week', params: { since: '7-days' }, data: catchup() },
    { name: 'overnight', params: { since: 'overnight' }, only: ['primary'], data: catchup({ BrickCatchUpZone: { tempoTimezone: 'America/New_York' } }) },
    { name: 'three-days', params: { since: '3-days' }, only: ['side', 'compact'], data: catchup() },
    { name: 'empty', params: { since: 'today' }, data: catchup({ BrickCatchUp: { projects: [] }, BrickCatchUpPosts: { projectActivityHighlights: [] }, BrickCatchUpNumbers: (v: Record<string, unknown>) => ({ catchupNumbers: { ...quietNumbers, since: v.since } }) }) },
    { name: 'no-updates', params: { since: 'today' }, only: ['primary', 'side'], data: catchup({ BrickCatchUpPosts: 'offline' }) },
    { name: 'unavailable', params: { since: 'today' }, only: ['side'], data: catchup({ BrickCatchUp: 'offline' }) },
    { name: 'loading', params: { since: 'today' }, only: ['side'], data: catchup({ BrickCatchUp: 'loading' }) },
  ] },
];
