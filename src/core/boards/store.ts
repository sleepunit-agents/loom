/** Boards in the household database (docs/specs/boards.md, "Records"). The rules are in model.ts; this file
 * only loads a board, stores what the rules returned, and marks what the agent has been handed. */
import { randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { blueprints, boardChanges, boardPlacements, boards, boardThreads, conversations, threads } from '../data/schema.js';
import { cleanLineOf } from '../line-name.js';
import { boardBrief, changeSentences, described, moreChanges, titleSaid } from './brief.js';
import { BLUEPRINTS_MAX, BOARDS_MAX, BOARDS_OPEN_MAX, FLOORS_MAX, TOLD_CHANGES_MAX } from './limits.js';
import { purposeEnd, purposeReadable, type Purpose } from './map.js';
import type { BoardLayout } from './layouts.js';
import { live, Refused, type Board, type ChangeRow, type Placement } from './model.js';

export const newBoardId = () => 'bd-' + randomUUID();
export const newPlacementId = () => 'pl-' + randomUUID();

export class BoardStore {
  constructor(readonly db: DataDatabase) {}

  row(id: string) {
    return this.db.select().from(boards).where(eq(boards.id, id)).get();
  }
  private placement(p: typeof boardPlacements.$inferSelect): Placement {
    return { id: p.id, brick: p.brick, params: JSON.parse(p.params) as Record<string, unknown>, rank: p.rank,
      placedByKind: p.placedByKind, removed: p.removedAt !== null, flagged: p.flaggedAt !== null };
  }
  /** A board with its live placements, or nothing if there is no such board. The placements it once had and has
   * no more stay as rows and are not loaded: a board that is changed for years still loads at most PLACEMENTS_MAX. */
  board(id: string): (Board & { thread: string; agentSeen: number }) | undefined {
    const row = this.row(id);
    if (!row) return;
    const placements = this.db.select().from(boardPlacements).where(and(eq(boardPlacements.board, id), isNull(boardPlacements.removedAt))).all()
      .map((p) => this.placement(p));
    return { id: row.id, title: row.title, revision: row.revision, closed: row.closedAt !== null, layout: row.layout, placements,
      thread: row.thread, agentSeen: row.agentSeen };
  }
  /** A thread's boards, in trail order: the open ones as they last joined, then the closed. */
  inThread(thread: string) {
    return this.db.select().from(boards).where(eq(boards.thread, thread)).orderBy(asc(boards.trailAt), asc(boards.id)).all();
  }
  trail(thread: string) {
    return this.db.select().from(boards).where(and(eq(boards.thread, thread), isNull(boards.closedAt)))
      .orderBy(asc(boards.trailAt), asc(boards.id)).all();
  }
  threadOfConversation(conversation: string) {
    return this.db.select({ id: threads.id }).from(threads).where(eq(threads.conversation, conversation)).get()?.id;
  }

  /** Refuses a line of work that would pass the map's ground floor. Nothing is closed or deleted to make room. */
  roomOnTrail(thread: string): void {
    const open = this.db.select({ n: count() }).from(boards).where(and(eq(boards.thread, thread), isNull(boards.closedAt), isNull(boards.parent))).get()!.n;
    if (open >= BOARDS_OPEN_MAX) throw new Refused(`This thread has ${BOARDS_OPEN_MAX} open lines of work, the most it may have. Close one, or dig from one that is open.`);
  }
  /** The board's floor: how many parents it has (a line of work is on floor 0). */
  floor(id: string): number {
    let n = 0, row = this.row(id);
    while (row?.parent && n <= FLOORS_MAX + 1) { n++; row = this.row(row.parent); }
    return n;
  }
  /** The open board dug from this one, if any: at most one (one stack a column). */
  openDig(id: string) {
    return this.db.select().from(boards).where(and(eq(boards.parent, id), isNull(boards.closedAt))).get();
  }
  /** The member a thread's conversation is with, or null. */
  memberOf(thread: string): string | null {
    return this.db.select({ member: conversations.member }).from(threads).innerJoin(conversations, eq(conversations.id, threads.conversation))
      .where(eq(threads.id, thread)).get()?.member ?? null;
  }
  /** A board's purpose, as stored; null for one that shows something. */
  purposeOf(row: { purposeKind: string | null; purposeRef: string | null }): Purpose | null {
    return row.purposeKind && row.purposeRef ? { kind: row.purposeKind as Purpose['kind'], ref: row.purposeRef } : null;
  }
  open(input: { thread: string; title: string; blueprint?: string; layout: BoardLayout; at: string; parent?: string; purpose?: Purpose }): string {
    if (!input.parent) this.roomOnTrail(input.thread);
    else if (this.floor(input.parent) + 1 > FLOORS_MAX) throw new Refused(`A dig may be at most ${FLOORS_MAX} floors above its line of work. Close one, or open a line of work.`);
    const all = this.db.select({ n: count() }).from(boards).where(eq(boards.thread, input.thread)).get()!.n;
    if (all >= BOARDS_MAX) throw new Refused(`This thread has had ${BOARDS_MAX} boards, the most it may have. Reopen a closed one (boards.list has them) or change one that is open.`);
    const id = newBoardId();
    this.db.insert(boards).values({ id, thread: input.thread, title: input.title, blueprint: input.blueprint ?? null, layout: input.layout,
      revision: 1, agentSeen: 0, openedAt: input.at, trailAt: input.at, changedAt: input.at,
      parent: input.parent ?? null, purposeKind: input.purpose?.kind ?? null, purposeRef: input.purpose?.ref ?? null }).run();
    return id;
  }
  /** Closes a board and every open board above it, each with its own close row, the highest first. Returns their ids,
   * the board asked for first (the lowest closed). */
  closeUp(id: string, actorKind: 'agent' | 'member' | 'loom', at: string): string[] {
    const up: string[] = [id];
    for (let i = 0; i < up.length; i++) { const dig = this.openDig(up[i]); if (dig) up.push(dig.id); }
    for (const board of [...up].reverse()) {
      const found = this.board(board)!;
      if (!found.closed) this.stamp(found, { revision: found.revision + 1, seq: 0, actorKind, change: 'close' }, at, { closedAt: at });
    }
    return up;
  }
  /** Reopens a board with its whole stack: every closed board between it and its nearest open ancestor, lowest
   * first, after closing whatever that ancestor has dug since. A line of work reopened takes the ground floor's room. */
  reopenUp(id: string, actorKind: 'agent' | 'member', at: string): string[] {
    const chain: (typeof boards.$inferSelect)[] = [];
    let row = this.row(id);
    while (row && row.closedAt !== null) { chain.unshift(row); row = row.parent ? this.row(row.parent) : undefined; }
    const anchor = row && row.closedAt === null ? row : undefined;
    if (!anchor) this.roomOnTrail(chain[0].thread);
    else { const dig = this.openDig(anchor.id); if (dig) this.closeUp(dig.id, actorKind, at); }
    for (const link of chain) {
      const found = this.board(link.id)!;
      this.stamp(found, { revision: found.revision + 1, seq: 0, actorKind, change: 'reopen' }, at, { closedAt: null, trailAt: at });
    }
    return chain.map((c) => c.id);
  }
  /** Where a page lands when boards close (the map's Landing): the open parent of the lowest board closed; a line of
   * work with none goes to the line of work left of it, else right of it, else nowhere (the conversation alone). */
  landing(lowest: string): string | null {
    const row = this.row(lowest);
    if (!row) return null;
    if (row.parent) { const parent = this.row(row.parent); if (parent && parent.closedAt === null) return parent.id; }
    let base = row;
    while (base.parent) { const up = this.row(base.parent); if (!up) break; base = up; }
    const lines = this.db.select().from(boards).where(and(eq(boards.thread, row.thread), isNull(boards.parent)))
      .orderBy(asc(boards.trailAt), asc(boards.id)).all();
    const at = lines.findIndex((l) => l.id === base.id);
    const open = (l: (typeof lines)[number]) => l.closedAt === null;
    return lines.slice(0, at).reverse().find(open)?.id ?? lines.slice(at + 1).find(open)?.id ?? null;
  }
  /** The board a thread's address opens on: the open board the member last had on screen, else the newest opened. */
  entry(thread: string): string | null {
    const open = this.trail(thread);
    const visited = open.filter((b) => b.visitedAt).sort((a, b) => a.visitedAt!.localeCompare(b.visitedAt!) || a.id.localeCompare(b.id)).at(-1);
    if (visited) return visited.id;
    return open.sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id)).at(-1)?.id ?? null;
  }
  /** The member had this board on screen. Not a change to the board: no row, no revision. */
  visit(board: string, at: string): boolean {
    return this.db.update(boards).set({ visitedAt: at }).where(eq(boards.id, board)).run().changes > 0;
  }
  /** Closes, as loom, every open board whose purpose ended after it last joined the map, with every board above it,
   * when the thread's member may still read the record; a reopened board whose purpose was already over stays open.
   * Returns the boards closed. */
  closeFinished(at: string): string[] {
    const closed: string[] = [];
    const rows = this.db.select().from(boards).where(and(isNull(boards.closedAt), sql`${boards.purposeKind} is not null`)).all();
    for (const row of rows) {
      const purpose = this.purposeOf(row);
      if (!purpose || closed.includes(row.id)) continue;
      const ended = purposeEnd(this.db, purpose);
      // An end that came before the board last joined the map, or that loom has dealt with, never closes it.
      if (!ended || ended <= row.trailAt || (row.purposeHandledAt && ended <= row.purposeHandledAt)) continue;
      if (this.row(row.id)?.closedAt !== null) continue;
      this.db.update(boards).set({ purposeHandledAt: ended }).where(eq(boards.id, row.id)).run();
      // A member who may not read the record now is not shown its end: the board stays, and this end is dealt with,
      // so access coming back later does not close it for this old event.
      const member = this.memberOf(row.thread);
      if (!member || !purposeReadable(this.db, member, purpose)) continue;
      closed.push(...this.closeUp(row.id, 'loom', at));
    }
    return closed;
  }
  /** Stores one revision: the board as the rules left it, and the rows that say what changed. */
  save(before: Board, after: Board, rows: readonly ChangeRow[], at: string, flagged: readonly string[] = []): void {
    const known = new Set(before.placements.map((p) => p.id));
    for (const p of after.placements) {
      if (!known.has(p.id))
        this.db.insert(boardPlacements).values({ id: p.id, board: after.id, brick: p.brick, params: JSON.stringify(p.params),
          rank: p.rank, placedByKind: p.placedByKind, placedAt: at, removedAt: p.removed ? at : null }).run();
      else {
        const old = before.placements.find((o) => o.id === p.id)!;
        if (old.rank !== p.rank || old.removed !== p.removed)
          this.db.update(boardPlacements).set({ rank: p.rank, ...(p.removed && !old.removed ? { removedAt: at } : {}) })
            .where(eq(boardPlacements.id, p.id)).run();
      }
    }
    for (const id of flagged) this.db.update(boardPlacements).set({ flaggedAt: at }).where(eq(boardPlacements.id, id)).run();
    this.db.update(boards).set({ title: after.title, revision: after.revision, changedAt: at }).where(eq(boards.id, after.id)).run();
    this.log(after.id, rows, at);
  }
  log(board: string, rows: readonly ChangeRow[], at: string): void {
    for (const r of rows)
      this.db.insert(boardChanges).values({ board, revision: r.revision, seq: r.seq, at, actorKind: r.actorKind, change: r.change,
        placement: r.placement ?? null, from: r.from === undefined ? null : String(r.from), to: r.to === undefined ? null : String(r.to),
        action: r.action ?? null, detail: r.detail ? JSON.stringify(r.detail) : null }).run();
  }
  /** One row that changes nothing but the board's own state: a close, a reopen, or a reported action. */
  stamp(board: Board, row: ChangeRow, at: string, set: { closedAt?: string | null; trailAt?: string } = {}): number {
    this.db.update(boards).set({ revision: row.revision, changedAt: at, ...set }).where(eq(boards.id, board.id)).run();
    this.log(board.id, [row], at);
    return row.revision;
  }

  private change(r: typeof boardChanges.$inferSelect): ChangeRow {
    // A title stored before the title rule is repeated without what the rule forbids, as `described` does.
    const text = (v: string | null) => (v === null ? undefined : r.change === 'title' ? cleanLineOf(v) : v);
    return { at: r.at, revision: r.revision, seq: r.seq, actorKind: r.actorKind, change: r.change, placement: r.placement ?? undefined,
      from: text(r.from), to: text(r.to), action: r.action ?? undefined,
      detail: r.detail ? (JSON.parse(r.detail) as Record<string, unknown>) : undefined };
  }
  /** The rows after revision `since`, oldest first: whole revisions only, `limit` rows at most, and whether there
   * are more. A caller reads on from the last revision it was given. */
  changes(board: string, since: number, limit: number): { rows: ChangeRow[]; more: boolean } {
    const rows = this.db.select().from(boardChanges).where(and(eq(boardChanges.board, board), gt(boardChanges.revision, since)))
      .orderBy(asc(boardChanges.revision), asc(boardChanges.seq)).limit(limit + 1).all();
    if (rows.length <= limit) return { rows: rows.map((r) => this.change(r)), more: false };
    const cut = rows[limit].revision;
    return { rows: rows.filter((r) => r.revision < cut).map((r) => this.change(r)), more: true };
  }
  /** The member's latest changes the agent has not been handed, oldest first, TOLD_CHANGES_MAX at most; how many
   * earlier ones there are; and the board with the removed placements those changes name, so each can be said. */
  private unseen(board: Board & { agentSeen: number }) {
    const mine = and(eq(boardChanges.board, board.id), gt(boardChanges.revision, board.agentSeen), eq(boardChanges.actorKind, 'member'));
    const rows = this.db.select().from(boardChanges).where(mine).orderBy(desc(boardChanges.revision), desc(boardChanges.seq))
      .limit(TOLD_CHANGES_MAX).all().reverse().map((r) => this.change(r));
    const more = rows.length < TOLD_CHANGES_MAX ? 0 : this.db.select({ n: count() }).from(boardChanges).where(mine).get()!.n - rows.length;
    const have = new Set(board.placements.map((p) => p.id));
    const gone = [...new Set(rows.map((r) => r.placement).filter((id): id is string => !!id && !have.has(id)))];
    const named = gone.length ? this.db.select().from(boardPlacements).where(and(eq(boardPlacements.board, board.id), inArray(boardPlacements.id, gone))).all().map((p) => this.placement(p)) : [];
    return { board: { ...board, placements: [...board.placements, ...named] }, unseen: rows, more };
  }
  /** The member looked at a flagged placement. Not a change to the board: no row, no revision. */
  seen(board: string, placement: string): boolean {
    return this.db.update(boardPlacements).set({ flaggedAt: null })
      .where(and(eq(boardPlacements.board, board), eq(boardPlacements.id, placement))).run().changes > 0;
  }
  /** What every agent call that takes a board returns with its result. Marks the member's changes as handed over. */
  handed(id: string) {
    const board = this.board(id);
    if (!board) throw new Refused('There is no such board in this thread.');
    const told = this.unseen(board);
    const meanwhile = [...changeSentences(told.board, told.unseen), ...(told.more ? [moreChanges(told.more)] : [])];
    this.db.update(boards).set({ agentSeen: board.revision }).where(eq(boards.id, id)).run();
    return { board: id, title: titleSaid(board.title), layout: board.layout, revision: board.revision, closed: board.closed,
      placements: live(board).map((p) => ({ placement: p.id, brick: p.brick, params: p.params, rank: p.rank, flagged: !!p.flagged })),
      described: described(board), meanwhile };
  }
  /** The brief a job is handed at start: the shown board, and the member changes in the thread the agent has
   * not been told (the latest TOLD_CHANGES_MAX, and a count of the rest). Marks them told. The shown board is the
   * one the member last sent from, or the newest on the trail. Only the shown board and the boards with something
   * untold are loaded. */
  takeBrief(thread: string): string {
    const all = this.inThread(thread);
    // The board the member last sent from, unless one has joined the trail since.
    const latest = (b: (typeof all)[number]) => (b.shownAt && b.shownAt > b.trailAt ? b.shownAt : b.closedAt ? '' : b.trailAt);
    const shownRow = all.filter((b) => latest(b)).sort((a, b) => latest(a).localeCompare(latest(b)) || a.id.localeCompare(b.id)).at(-1);
    const loaded = all.filter((row) => row.agentSeen < row.revision || row.id === shownRow?.id).map((row) => this.unseen(this.board(row.id)!));
    const text = boardBrief(shownRow ? loaded.find((l) => l.board.id === shownRow.id)!.board : null, loaded);
    for (const { board, unseen, more } of loaded)
      if (unseen.length || more || board.id === shownRow?.id)
        this.db.update(boards).set({ agentSeen: board.revision }).where(eq(boards.id, board.id)).run();
    return text;
  }

  /** Whether the thread's member uses the page that shows boards. Only then is an agent offered them. */
  attended(thread: string): boolean {
    return !!this.db.select({ thread: boardThreads.thread }).from(boardThreads).where(eq(boardThreads.thread, thread)).get();
  }
  /** The member sent from the page that shows boards, with this board on screen or none. */
  sentFrom(thread: string, board: string | null, at: string): void {
    this.db.insert(boardThreads).values({ thread, since: at }).onConflictDoNothing().run();
    if (board) this.show(thread, board, at);
  }
  /** The member sent a message while looking at this board. */
  show(thread: string, board: string, at: string): void {
    const row = this.row(board);
    if (!row || row.thread !== thread) throw new Refused('That board is not in this thread.');
    this.db.update(boards).set({ shownAt: at }).where(eq(boards.id, board)).run();
  }

  /** A blueprint belongs to an agent and a member: the member of the thread it was saved in. */
  blueprintsOf(agent: string, member: string) {
    return this.db.select().from(blueprints).where(and(eq(blueprints.agent, agent), eq(blueprints.member, member))).orderBy(asc(blueprints.name)).all();
  }
  blueprint(agent: string, member: string, id: string) {
    return this.db.select().from(blueprints).where(and(eq(blueprints.id, id), eq(blueprints.agent, agent), eq(blueprints.member, member))).get();
  }
  usedBlueprint(id: string, at: string): void {
    const row = this.db.select({ uses: blueprints.uses }).from(blueprints).where(eq(blueprints.id, id)).get();
    if (row) this.db.update(blueprints).set({ usedAt: at, uses: row.uses + 1 }).where(eq(blueprints.id, id)).run();
  }
  /** Saves under a name: a name this agent already uses for this member is replaced and keeps its id and uses. */
  saveBlueprint(input: { agent: string; member: string; name: string; description: string; parameters: string; design: string; layout: BoardLayout; at: string; newId: () => string }): string {
    const { agent, member, name, at, newId, ...values } = input;
    const mine = and(eq(blueprints.agent, agent), eq(blueprints.member, member));
    const existing = this.db.select({ id: blueprints.id }).from(blueprints).where(and(mine, eq(blueprints.name, name))).get();
    if (existing) { this.db.update(blueprints).set(values).where(eq(blueprints.id, existing.id)).run(); return existing.id; }
    if (this.db.select({ n: count() }).from(blueprints).where(mine).get()!.n >= BLUEPRINTS_MAX)
      throw new Refused(`There are ${BLUEPRINTS_MAX} blueprints for this member, the most there may be. Save under the name of one that is no longer needed: that replaces it.`);
    const id = newId();
    this.db.insert(blueprints).values({ id, agent, member, name, createdAt: at, ...values }).run();
    return id;
  }
}
