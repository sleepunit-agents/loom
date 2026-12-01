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
import { agents, boardChanges, boards, jobs, members } from '../data/schema.js';
import { Operations } from '../operations/index.js';
import { CommsMessages } from '../conversations/messages.js';
import type { Viewer } from '../../policy.js';
import { registerBoardOperations } from './operations.js';
import { BOARDS_OPEN_MAX, FLOORS_MAX } from './limits.js';
import { boardsMail } from './brief.js';

const open: (() => void)[] = [];
afterEach(() => { while (open.length) open.pop()!(); });

async function household() {
  const client = new Database(':memory:');
  const clock = new FakeClock(), now = () => new Date(clock.now()).toISOString();
  const db = createDataSchema(client, now);
  db.insert(members).values({ id: 'sam', role: 'owner', joinedAt: now() }).run();
  db.insert(agents).values({ id: 'art', about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }).run();
  const operations = new Operations(client, clock, () => {}, {
    receipts: new OperationResults(db), writes: new DataWrites(db, { refreshAccess() {}, changed() {} }), reportError(error) { throw error; },
  });
  const comms = new CommsMessages(db, { async seal(w) { return Buffer.from(w); }, async open(b) { return Buffer.from(b).toString(); }, hash: (w) => 'h:' + w }, now);
  const thread = comms.threads.open({ id: 'th:sam', member: 'sam', agent: 'art', title: 'Household' });
  const body = { job: { id: 'job-1' }, cv: { id: thread.conversation, agent: 'art' } };
  const store = registerBoardOperations(operations, db, ((viewer: Viewer) => (viewer.id === 'body' ? body : undefined)) as never, (w) => 'h:' + w);
  store.sentFrom('th:sam', null, now());
  let n = 0;
  const as = (viewer: Viewer) => async (name: string, input: unknown) => {
    clock.advance(1000);
    return operations.callAsync('http', viewer, name, input, 'c' + ++n, true, () => true) as Promise<{ ok: boolean; code?: string; message?: string; value?: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const agent = as({ kind: 'agent', id: 'body' }), member = as({ kind: 'member', id: 'sam' });
  const line = async (title: string) => (await agent('boards.open', { title })).value.board as string;
  const dig = async (under: string, title: string, more: object = {}) => (await agent('boards.open', { title, dig: under, ...more }));
  const row = (id: string) => db.select().from(boards).where(eq(boards.id, id)).get()!;
  const isOpen = (id: string) => row(id).closedAt === null;
  const fixture = { client, db, clock, now, store, agent, member, line, dig, row, isOpen, conversation: thread.conversation };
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
    expect(closed.value.closed).toEqual([b, c]);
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
