/** The map (docs/specs/boards.md, "The map"; t-2506): digs, cascades, reopening a stack, landing, the thread's entry,
 * visits, purposes and the boards loom closes when a purpose ends, and each board's mark. A real household database
 * with the board operations registered on it, as in house.fixture.ts. */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { FakeClock } from '../clock.js';
import { createDataSchema } from '../data/database.js';
import { OperationResults } from '../data/operation-results.js';
import { DataWrites } from '../data/writes.js';
import { agents, approvalRecord, approvals, boardChanges, boards, changeReviewRounds, changes, inbox, jobs, memberAgents, members } from '../data/schema.js';
import { Operations } from '../operations/index.js';
import { CommsMessages } from '../conversations/messages.js';
import type { Viewer } from '../../policy.js';
import { registerBoardOperations } from './operations.js';
import { BOARDS_OPEN_MAX, FLOORS_MAX } from './limits.js';
import { boardsMail } from './brief.js';

const open: (() => void)[] = [];
afterEach(() => { while (open.length) open.pop()!(); });

async function household(role: 'owner' | 'member' = 'owner') {
  const client = new Database(':memory:');
  const clock = new FakeClock(), now = () => new Date(clock.now()).toISOString();
  const db = createDataSchema(client, now);
  db.insert(members).values({ id: 'sam', role, joinedAt: now() }).run();
  for (const id of ['art', 'mira']) db.insert(agents).values({ id, about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }).run();
  db.insert(memberAgents).values({ member: 'sam', agent: 'art' }).run();
  const operations = new Operations(client, clock, () => {}, {
    receipts: new OperationResults(db), writes: new DataWrites(db, { refreshAccess() {}, changed() {} }), reportError(error) { throw error; },
  });
  const comms = new CommsMessages(db, { async seal(w) { return Buffer.from(w); }, async open(b) { return Buffer.from(b).toString(); }, hash: (w) => 'h:' + w }, now);
  const thread = comms.threads.open({ id: 'th:sam', member: 'sam', agent: 'art', title: 'Household' });
  const body = { job: { id: 'job-1' }, cv: { id: thread.conversation, agent: 'art' } };
  // The agent's body as loom resolves it: the agent, working for the member whose job it is.
  const store = registerBoardOperations(operations, db, ((viewer: Viewer) => (viewer.kind === 'agent' && viewer.id === 'art' ? body : undefined)) as never, (w) => 'h:' + w);
  store.sentFrom('th:sam', null, now());
  let n = 0;
  const as = (viewer: Viewer) => async (name: string, input: unknown) => {
    clock.advance(1000);
    return operations.callAsync('http', viewer, name, input, 'c' + ++n, true, () => true) as Promise<{ ok: boolean; code?: string; message?: string; value?: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const agent = as({ kind: 'agent', id: 'art', workingFor: 'sam' }), member = as({ kind: 'member', id: 'sam' });
  const line = async (title: string) => (await agent('boards.open', { title })).value.board as string;
  const dig = async (under: string, title: string, more: object = {}) => (await agent('boards.open', { title, dig: under, ...more }));
  const row = (id: string) => db.select().from(boards).where(eq(boards.id, id)).get()!;
  const isOpen = (id: string) => row(id).closedAt === null;
  const fixture = { client, db, clock, now, store, agent, member, line, dig, row, isOpen, conversation: thread.conversation, comms };
  open.push(() => { operations.close(); client.close(); });
  return fixture;
}

describe('digs and stacks', () => {
  it('opens a dig above the board it names, and a new dig from the same board closes the old one and everything above it', async () => {
    const f = await household();
    const a = await f.line('A');
    const b = (await f.dig(a, 'B')).value.board as string;
    const c = (await f.dig(b, 'C')).value.board as string;
    expect([f.row(b).parent, f.row(c).parent]).toEqual([a, b]);
    const d = await f.dig(a, 'D');
    expect(d.ok).toBe(true);
    // One stack a column: B and C close (the highest first), and the page on either goes to the new dig.
    expect(d.value.replaced).toEqual([b, c]);
    expect([f.isOpen(b), f.isOpen(c), f.isOpen(d.value.board)]).toEqual([false, false, true]);
    const order = f.db.select().from(boardChanges).all().filter((r) => r.change === 'close').map((r) => r.board);
    expect(order).toEqual([c, b]);
  });
  it('refuses a dig from a closed board, from a board in another thread, and past the fourth floor', async () => {
    const f = await household();
    let under = await f.line('Ground');
    for (let floor = 1; floor <= FLOORS_MAX; floor++) under = (await f.dig(under, 'Floor ' + floor)).value.board;
    const past = await f.dig(under, 'Too high');
    expect(past.ok).toBe(false);
    expect(past.message).toMatch(/at most 4 floors/);
    await f.agent('boards.close', { board: under });
    expect((await f.dig(under, 'From closed')).message).toMatch(/closed/);
    expect((await f.dig('bd-nowhere', 'Nowhere')).code).toBe('denied');
  });
  it('counts only lines of work against the limit: digs do not take the ground floor\'s room', async () => {
    const f = await household();
    let first = '';
    for (let i = 0; i < BOARDS_OPEN_MAX; i++) { const id = await f.line('Line ' + i); first ||= id; }
    expect((await f.agent('boards.open', { title: 'One more' })).message).toMatch(/20 open lines of work/);
    expect((await f.dig(first, 'A dig')).ok).toBe(true);
  });
});

describe('closing and reopening', () => {
  it('closes every board above the one closed, and lands on the parent of the lowest board closed (t-2513)', async () => {
    const f = await household();
    const a = await f.line('A'), b = (await f.dig(a, 'B')).value.board, c = (await f.dig(b, 'C')).value.board;
    const closed = await f.member('boards.close', { board: b });
    expect(closed.value.closedBoards).toEqual([b, c]);
    expect([f.isOpen(a), f.isOpen(b), f.isOpen(c)]).toEqual([true, false, false]);
    // Whether the page was on B or on C, it lands on A, the parent of B, the lowest board closed.
    expect(closed.value.landing).toBe(a);
  });
  it('lands a closed line of work on the line left of it, else right of it, else nowhere (the conversation alone)', async () => {
    const f = await household();
    const one = await f.line('One'), two = await f.line('Two'), three = await f.line('Three');
    expect((await f.agent('boards.close', { board: two })).value.landing).toBe(one);
    expect((await f.agent('boards.close', { board: one })).value.landing).toBe(three);
    expect((await f.agent('boards.close', { board: three })).value.landing).toBeNull();
  });
  it('reopens a dig with its whole stack, closing what its nearest open ancestor dug since', async () => {
    const f = await household();
    const a = await f.line('A'), b = (await f.dig(a, 'B')).value.board, c = (await f.dig(b, 'C')).value.board;
    const d = (await f.dig(a, 'D')).value.board;
    const back = await f.agent('boards.reopen', { board: c });
    expect(back.value.reopened).toEqual([b, c]);
    expect([f.isOpen(a), f.isOpen(b), f.isOpen(c), f.isOpen(d)]).toEqual([true, true, true, false]);
  });
});

describe('visits and the thread\'s entry', () => {
  it('records a visit for the member only, with no change row and no new revision', async () => {
    const f = await household();
    const a = await f.line('A');
    const before = f.row(a), rows = f.db.select().from(boardChanges).all().length;
    expect((await f.member('boards.visit', { board: a })).ok).toBe(true);
    expect(f.row(a).visitedAt).not.toBeNull();
    expect([f.row(a).revision, f.db.select().from(boardChanges).all().length]).toEqual([before.revision, rows]);
    expect((await f.agent('boards.visit', { board: a })).ok).toBe(false);
  });
  it('enters a thread on the open board the member last visited, else the newest opened (t-2514)', async () => {
    const f = await household();
    const a = await f.line('A'), b = await f.line('B');
    expect(f.store.entry('th:sam')).toBe(b);
    await f.member('boards.visit', { board: a });
    expect(f.store.entry('th:sam')).toBe(a);
    await f.agent('boards.close', { board: a });
    expect(f.store.entry('th:sam')).toBe(b);
  });
});

describe('purposes', () => {
  const job = (f: Awaited<ReturnType<typeof household>>, id: string, state: 'running' | 'done') =>
    f.db.insert(jobs).values({ id, agent: 'art', title: 'Session', state, brief: '', model: 'm', startedByKind: 'agent', startedBy: 'art',
      houseRepository: 'r', houseFile: 'Housefile', houseBranch: 'next', queuedAt: f.now(), conversation: f.conversation,
      ...(state === 'done' ? { endedAt: f.now() } : {}) }).run();
  it('refuses a purpose naming a record the member may not read, as one that is not there', async () => {
    const f = await household();
    const refused = await f.agent('boards.open', { title: 'Review', purpose: { kind: 'review', ref: 'github:acme/app#9' } });
    expect([refused.ok, refused.code]).toEqual([false, 'denied']);
  });
  it('closes a board, and every board above it, as loom when its purpose ends; marks it working, then not', async () => {
    const f = await household();
    job(f, 'job-s', 'running');
    const a = await f.line('A');
    const s = (await f.dig(a, 'Session', { purpose: { kind: 'session', ref: f.conversation } })).value.board as string;
    const above = (await f.dig(s, 'A finding')).value.board as string;
    const listed = (await f.agent('boards.list', {})).value.boards.find((x: { board: string }) => x.board === s);
    expect(listed).toMatchObject({ parent: a, purpose: { kind: 'session', ref: f.conversation }, mark: 'working' });
    expect(f.store.closeFinished(f.now())).toEqual([]);
    f.clock.advance(1000);
    f.db.update(jobs).set({ state: 'done', endedAt: f.now() }).where(eq(jobs.id, 'job-s')).run();
    expect(f.store.closeFinished(f.now())).toEqual([s, above]);
    expect([f.isOpen(a), f.isOpen(s), f.isOpen(above)]).toEqual([true, false, false]);
    const closes = f.db.select().from(boardChanges).all().filter((r) => r.change === 'close');
    expect(closes.map((r) => [r.board, r.actorKind])).toEqual([[above, 'loom'], [s, 'loom']]);
    // Reopened after its purpose ended, it stays open: loom closed it when the purpose ended, at that moment.
    await f.member('boards.reopen', { board: s });
    expect(f.store.closeFinished(f.now())).toEqual([]);
    expect(f.isOpen(s)).toBe(true);
    expect((await f.agent('boards.list', {})).value.boards.find((x: { board: string }) => x.board === s).mark).toBe('done');
  });
});

describe('marks', () => {
  it('says needs you for an unseen flag, and moved for a change after the member\'s last visit', async () => {
    const f = await household();
    const a = await f.line('A');
    const mark = async () => (await f.agent('boards.list', {})).value.boards.find((x: { board: string }) => x.board === a).mark;
    expect(await mark()).toBeNull();
    await f.member('boards.visit', { board: a });
    expect(await mark()).toBeNull();
    const placed = await f.agent('boards.change', { board: a, changes: [{ change: 'place', brick: 'tickets', params: {} }] });
    expect(await mark()).toBe('moved');
    await f.agent('boards.change', { board: a, changes: [{ change: 'flag', placement: placed.value.placements[0].placement }] });
    expect(await mark()).toBe('needs-you');
  });
});

describe('what the agent is told', () => {
  it('names dig and purpose, and when to use each', () => {
    const mail = boardsMail('BRIEF');
    expect(mail).toContain('boards.open {title, layout?, blueprint?, arguments?, dig?, purpose?}');
    expect(mail).toContain('boards.open {dig: that board} opens above it');
    expect(mail).toContain('Loom closes it, and what is above it, when that ends');
  });
});

type F = Awaited<ReturnType<typeof household>>;
const change = (f: F, id: string, over: object = {}) => f.db.insert(changes).values({ id, repository: 'acme/app', number: 9, title: 'Pump', body: '',
  url: 'https://github.com/acme/app/pull/9', state: 'open', draft: false, authorLogin: 'bot', project: null, agent: 'art', branch: 'b', headCommit: 'a'.repeat(40),
  baseBranch: 'next', checks: 'passing', review: 'approved', mergeable: 'yes', waitingOn: 'author', openedAt: f.now(), updatedAt: f.now(), ...over }).run();
const card = (f: F, id: string) => f.db.insert(approvals).values({ id, kind: 'command', target: id, what: 'w', why: 'w', agent: 'art', askedFrom: 'test',
  actingFor: 'sam', member: 'sam', project: null, conversation: f.conversation, state: 'pending', minutes: 5, ask: 'a', ifYes: 'y', ifNo: 'n', details: '', askedAt: f.now() }).run();
const asks = (f: F, id: string) => f.db.insert(inbox).values({ id, toKind: 'person', to: 'sam', conversation: f.conversation, source: 'handoff', sourceId: id,
  fromKind: 'agent', fromId: 'art', at: f.now(), changedAt: f.now(), state: 'waiting', answers: 'words' }).run();
const listed = async (f: F, board: string) => (await f.agent('boards.list', {})).value.boards.find((x: { board: string }) => x.board === board);
const runJob = (f: F, id: string, state: 'running' | 'done') => f.db.insert(jobs).values({ id, agent: 'art', title: 'Session', state, brief: '', model: 'm',
  startedByKind: 'agent', startedBy: 'art', houseRepository: 'r', houseFile: 'Housefile', houseBranch: 'next', queuedAt: f.now(), conversation: f.conversation,
  ...(state === 'done' ? { endedAt: f.now() } : {}) }).run();

describe('round 1 of #2441', () => {
  it('refuses a purpose the calling agent may not read even when the member may, and lists no purpose or mark for one', async () => {
    const f = await household();
    // The member's private conversation with another agent: theirs to read, not this agent's.
    const other = f.comms.threads.open({ id: 'th:mira', member: 'sam', agent: 'mira', title: 'Private' });
    const refused = await f.agent('boards.open', { title: 'Peek', purpose: { kind: 'session', ref: other.conversation } });
    expect([refused.ok, refused.code]).toEqual([false, 'denied']);
    expect((await f.member('boards.open', { thread: 'th:sam', place: { brick: 'tickets' }, purpose: { kind: 'session', ref: other.conversation } })).ok).toBe(true);
    const board = f.store.trail('th:sam').at(-1)!.id;
    expect(await listed(f, board)).toMatchObject({ purpose: null, mark: null });
  });
  it('marks a board working for a session it shows, and needs-you for a session waiting on the member', async () => {
    const f = await household();
    runJob(f, 'job-r', 'running');
    const a = await f.line('A');
    await f.agent('boards.change', { board: a, changes: [{ change: 'place', brick: 'session', params: { session: f.conversation } }] });
    expect((await listed(f, a)).mark).toBe('working');
    asks(f, 'in-word');
    expect((await listed(f, a)).mark).toBe('needs-you');
    const s = (await f.dig(a, 'Session', { purpose: { kind: 'session', ref: f.conversation } })).value.board;
    expect((await listed(f, s)).mark).toBe('needs-you');
  });
  it('marks a board moved when its purpose record changes after the visit, with no change to the board', async () => {
    const f = await household();
    change(f, 'github:acme/app#9');
    const a = await f.line('A');
    const r = (await f.dig(a, 'Review', { purpose: { kind: 'review', ref: 'github:acme/app#9' } })).value.board;
    await f.member('boards.visit', { board: r });
    expect((await listed(f, r)).mark).toBeNull();
    f.clock.advance(5000);
    f.db.update(changes).set({ updatedAt: f.now(), headCommit: 'b'.repeat(40) }).where(eq(changes.id, 'github:acme/app#9')).run();
    expect((await listed(f, r)).mark).toBe('moved');
  });
  it('closes for a review merged, an approval decided and a question answered', async () => {
    const f = await household();
    change(f, 'github:acme/app#9'); card(f, 'a-1'); asks(f, 'in-q');
    const a = await f.line('A');
    const r = (await f.dig(a, 'Review', { purpose: { kind: 'review', ref: 'github:acme/app#9' } })).value.board;
    const b = await f.line('B');
    const ap = (await f.dig(b, 'Card', { purpose: { kind: 'approval', ref: 'a-1' } })).value.board;
    // A question to the member is theirs to read, not the agent's: the member opens its board.
    const c = await f.line('C');
    const q = (await f.member('boards.open', { thread: 'th:sam', place: { brick: 'question', params: { item: 'in-q' } }, dig: c, purpose: { kind: 'question', ref: 'in-q' } })).value.board;
    expect(f.store.closeFinished(f.now())).toEqual([]);
    f.clock.advance(5000);
    f.db.update(changes).set({ state: 'merged', closedAt: f.now(), updatedAt: f.now() }).where(eq(changes.id, 'github:acme/app#9')).run();
    f.db.update(approvals).set({ state: 'allowed', decidedAt: f.now(), decidedBy: 'sam' }).where(eq(approvals.id, 'a-1')).run();
    f.db.update(inbox).set({ state: 'answered', answeredAt: f.now(), changedAt: f.now(), answer: 'yes' }).where(eq(inbox.id, 'in-q')).run();
    expect(f.store.closeFinished(f.now()).sort()).toEqual([r, ap, q].sort());
    expect([f.isOpen(a), f.isOpen(b), f.isOpen(c)]).toEqual([true, true, true]);
  });
  it('lets an end pass that the member may not read, and never closes for it once they may (handled)', async () => {
    const f = await household('member');
    // A pull request of another agent's, in no project: a member who does not have that agent may not read it.
    change(f, 'github:acme/app#9', { agent: 'mira' });
    const a = await f.line('A');
    f.db.insert(memberAgents).values({ member: 'sam', agent: 'mira' }).run();
    const r = (await f.member('boards.open', { thread: 'th:sam', place: { brick: 'pull', params: { change: 'github:acme/app#9' } }, dig: a, purpose: { kind: 'review', ref: 'github:acme/app#9' } })).value.board;
    f.db.delete(memberAgents).where(eq(memberAgents.agent, 'mira')).run();
    f.clock.advance(5000);
    f.db.update(changes).set({ state: 'closed', closedAt: f.now(), updatedAt: f.now() }).where(eq(changes.id, 'github:acme/app#9')).run();
    expect(f.store.closeFinished(f.now())).toEqual([]);
    expect(f.isOpen(r)).toBe(true);
    expect(f.row(r).purposeHandledAt).not.toBeNull();
    f.db.insert(memberAgents).values({ member: 'sam', agent: 'mira' }).run();
    expect(f.store.closeFinished(f.now())).toEqual([]);
    expect(f.isOpen(r)).toBe(true);
  });
});

describe('round 2 of #2441', () => {
  it('marks a review board moved when a review round is filed after the visit, with no change to the pull request', async () => {
    const f = await household();
    change(f, 'github:acme/app#9');
    runJob(f, 'job-review', 'done');
    f.db.insert(changeReviewRounds).values({ job: 'job-review', change: 'github:acme/app#9', headCommit: 'a'.repeat(40), tier: 'medium', round: 1, requestedAt: f.now() }).run();
    const a = await f.line('A');
    const r = (await f.dig(a, 'Review', { purpose: { kind: 'review', ref: 'github:acme/app#9' } })).value.board;
    await f.member('boards.visit', { board: r });
    expect((await listed(f, r)).mark).toBeNull();
    f.clock.advance(5000);
    f.db.update(changeReviewRounds).set({ verdict: 'BLOCKING', findings: 'f', completedAt: f.now() }).where(eq(changeReviewRounds.job, 'job-review')).run();
    expect((await listed(f, r)).mark).toBe('moved');
  });
  it('closes a board for an approval withdrawn after it opened, at the withdrawal\'s own time', async () => {
    const f = await household();
    card(f, 'a-merge');
    const a = await f.line('A');
    const c = (await f.dig(a, 'Card', { purpose: { kind: 'approval', ref: 'a-merge' } })).value.board;
    f.clock.advance(5000);
    // A withdrawal records no decision; its time is the card's own withdraw event.
    f.db.update(approvals).set({ state: 'withdrawn', expiresAt: null }).where(eq(approvals.id, 'a-merge')).run();
    f.db.insert(approvalRecord).values({ at: f.now(), event: 'withdraw', approval: 'a-merge', agent: 'art', note: 'stale head' }).run();
    expect(f.store.closeFinished(f.now())).toEqual([c]);
    expect(f.isOpen(c)).toBe(false);
  });
});

describe('round 3 of #2441', () => {
  it('ends an answered card at its answer: using or expiring the allowance later never closes a reopened board again', async () => {
    const f = await household();
    card(f, 'a-1');
    const a = await f.line('A');
    const c = (await f.dig(a, 'Card', { purpose: { kind: 'approval', ref: 'a-1' } })).value.board;
    const d = (await f.dig(c, 'Above')).value.board;
    f.clock.advance(5000);
    f.db.update(approvals).set({ state: 'allowed', decidedAt: f.now(), decidedBy: 'sam' }).where(eq(approvals.id, 'a-1')).run();
    expect(f.store.closeFinished(f.now())).toEqual(expect.arrayContaining([c]));
    expect(f.isOpen(d)).toBe(false);
    expect((await f.agent('boards.reopen', { board: d })).ok).toBe(true);
    expect([f.isOpen(c), f.isOpen(d)]).toEqual([true, true]);
    f.clock.advance(5000);
    f.db.update(approvals).set({ state: 'used', usedAt: f.now() }).where(eq(approvals.id, 'a-1')).run();
    expect(f.store.closeFinished(f.now())).toEqual([]);
    f.clock.advance(5000);
    f.db.update(approvals).set({ state: 'expired', expiresAt: f.now() }).where(eq(approvals.id, 'a-1')).run();
    expect(f.store.closeFinished(f.now())).toEqual([]);
    expect([f.isOpen(c), f.isOpen(d)]).toEqual([true, true]);
  });
  it('says needs you for the approvals queue while a request waits that the member may answer, and not otherwise', async () => {
    const f = await household();
    const a = await f.line('A');
    await f.agent('boards.change', { board: a, changes: [{ change: 'place', brick: 'approvals', params: {} }] });
    expect((await listed(f, a)).mark).not.toBe('needs-you');
    card(f, 'a-2');
    expect((await listed(f, a)).mark).toBe('needs-you');
    const b = await f.line('B');
    await f.agent('boards.change', { board: b, changes: [{ change: 'place', brick: 'approvals', params: { state: 'answered' } }] });
    expect((await listed(f, b)).mark).not.toBe('needs-you');
    const m = await household('member');
    const q = await m.line('Q');
    await m.agent('boards.change', { board: q, changes: [{ change: 'place', brick: 'approvals', params: {} }] });
    card(m, 'a-3');
    expect((await listed(m, q)).mark).not.toBe('needs-you');
  });
});

describe('round 4 of #2441', () => {
  it('says needs you for a pending card only to a member who may answer it, alone or through a session', async () => {
    const f = await household('member');
    card(f, 'a-9');
    const a = await f.line('A');
    await f.agent('boards.change', { board: a, changes: [{ change: 'place', brick: 'approval', params: { approval: 'a-9' } }, { change: 'place', brick: 'session', params: { session: f.conversation } }] });
    expect((await listed(f, a)).mark).not.toBe('needs-you');
    const o = await household();
    card(o, 'a-9');
    const b = await o.line('B');
    await o.agent('boards.change', { board: b, changes: [{ change: 'place', brick: 'approval', params: { approval: 'a-9' } }] });
    expect((await listed(o, b)).mark).toBe('needs-you');
  });
  it('does not say needs you for an FYI item (no answers) in a session', async () => {
    const f = await household();
    const a = await f.line('A');
    await f.agent('boards.change', { board: a, changes: [{ change: 'place', brick: 'session', params: { session: f.conversation } }] });
    f.db.insert(inbox).values({ id: 'in-fyi', toKind: 'person', to: 'sam', conversation: f.conversation, source: 'handoff', sourceId: 'in-fyi',
      fromKind: 'agent', fromId: 'art', at: f.now(), changedAt: f.now(), state: 'waiting' }).run();
    expect((await listed(f, a)).mark).not.toBe('needs-you');
  });
});

describe('round 5 of #2441', () => {
  it('keeps the agent\'s boolean closed on boards.close and lists the boards closed beside it', async () => {
    const f = await household();
    const a = await f.line('A'), b = (await f.dig(a, 'B')).value.board;
    const done = await f.agent('boards.close', { board: a });
    expect([done.value.closed, done.value.closedBoards]).toEqual([true, [a, b]]);
  });
});
