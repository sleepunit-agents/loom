/** The door's board operations (docs/specs/boards.md, "Operations"). Two callers: a job's body, for boards in
 * that job's own thread and blueprints of its own agent; and the thread's member, with a narrower hand. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { CLEAN_LINE, isCleanLine } from '../line-name.js';
import type { Viewer } from '../../policy.js';
import type { DataDatabase } from '../data/database.js';
import { conversations, threads } from '../data/schema.js';
import { operation, OperationError, type Context, type Operations } from '../operations/index.js';
import type { conversationBodyScope } from '../conversations/body-scope.js';
import { householdOwner } from '../../shared-sharing.js';
import { catalogue } from './bricks.js';
import { titleSaid } from './brief.js';
import { CHANGES_PER_CALL_MAX, PARAMS_JSON_MAX, PARAMS_KEY_MAX, PARAMS_KEYS_MAX, PLACEMENTS_MAX, READ_CHANGES_DEFAULT, READ_CHANGES_MAX, READ_CHANGES_MIN } from './limits.js';
import { boardLayouts, layoutCatalogue, type BoardLayout } from './layouts.js';
import { actRow, applyChanges, bigOf, live, designFrom, fill, filled, placeable, Refused, TITLE_RULE, validTitle, type Change, type Design } from './model.js';
import { BoardStore, newPlacementId } from './store.js';
import { boardMark, purposeKinds, purposeReadable, readableBy, type Purpose } from './map.js';

type BodyScope = ReturnType<typeof conversationBodyScope>;
const id = z.string().min(1).max(200);
const params = z.record(z.string(), z.unknown());
/** A brick's params, an action's detail, a blueprint's arguments: bounded here, before the brick's own schema reads
 * them, and refused in words the caller can act on. */
function sized(what: string, value: Record<string, unknown> | undefined): void {
  if (!value) return;
  const keys = Object.keys(value);
  if (keys.length > PARAMS_KEYS_MAX || keys.some((k) => k.length > PARAMS_KEY_MAX))
    throw new Refused(`${what} holds at most ${PARAMS_KEYS_MAX} names, each of at most ${PARAMS_KEY_MAX} characters.`);
  if (JSON.stringify(value).length > PARAMS_JSON_MAX)
    throw new Refused(`${what} is too long: at most ${PARAMS_JSON_MAX} characters as JSON. Each value is an id, a choice or a whole number.`);
}
/** Longer than any title, so a title that is too long or not one clean line is refused in words (TITLE_RULE). */
const title = z.string().max(1000);
const BLUEPRINT_NAME_MAX = 80, BLUEPRINT_DESCRIPTION_MAX = 300;
const change = z.discriminatedUnion('change', [
  z.object({ change: z.literal('place'), brick: z.string().min(1).max(80), params: params.optional(), rank: z.number().int().optional() }).strict(),
  z.object({ change: z.literal('remove'), placement: id }).strict(),
  z.object({ change: z.literal('rank'), placement: id, rank: z.number().int() }).strict(),
  z.object({ change: z.literal('title'), title }).strict(),
  z.object({ change: z.literal('maximize'), placement: id }).strict(),
  z.object({ change: z.literal('flag'), placement: id }).strict(),
]);
const any = z.unknown();
const purpose = z.object({ kind: z.enum(purposeKinds), ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._\/@#-]{0,199}$/) }).strict();

export function registerBoardOperations(operations: Operations, db: DataDatabase, body: BodyScope, hash: (words: string) => string): BoardStore {
  const store = new BoardStore(db);
  const at = (ctx: Context) => new Date(ctx.now).toISOString();
  /** The thread a job's body is working in, its agent, and the member the thread's conversation is with. */
  const working = (viewer: Viewer) => {
    const found = body(viewer);
    const thread = found && store.threadOfConversation(found.cv.id);
    // Boards are offered only where the member has the second window to see them.
    if (!thread || !store.attended(thread)) return;
    const member = db.select({ member: conversations.member }).from(conversations).where(eq(conversations.id, found.cv.id)).get()?.member ?? null;
    return { thread, agent: found.cv.agent, member };
  };
  /** Blueprints are an agent's for one member. A thread that is no one member's has none. */
  const blueprintsFor = (viewer: Viewer) => {
    const job = working(viewer)!;
    if (!job.member) throw new Refused('Blueprints are kept for a member, and this thread is not one member\'s own.');
    return { agent: job.agent, member: job.member };
  };
  /** A member owns a thread when its conversation is theirs, in loom's own venue. */
  const owns = (viewer: Viewer, thread: string) =>
    viewer.kind === 'member' &&
    !!db.select({ id: threads.id }).from(threads).innerJoin(conversations, eq(conversations.id, threads.conversation))
      .where(and(eq(threads.id, thread), eq(conversations.member, viewer.id), eq(conversations.venue, 'loom'))).get();
  const actor = (viewer: Viewer, thread: string): 'agent' | 'member' | undefined =>
    working(viewer)?.thread === thread ? 'agent' : owns(viewer, thread) ? 'member' : undefined;
  const mayBoard = (viewer: Viewer, board: string) => {
    const row = store.row(board);
    return !!row && !!actor(viewer, row.thread);
  };
  const loaded = (viewer: Viewer, board: string) => {
    const found = store.board(board);
    const who = found && actor(viewer, found.thread);
    if (!found || !who) throw new OperationError('denied', 'There is no such board in this thread.');
    return { board: found, who };
  };
  const result = (who: 'agent' | 'member', board: string) =>
    who === 'agent' ? store.handed(board) : { board, revision: store.row(board)!.revision };
  const common = {
    refuses: true, doors: ['http'] as ['http'], write: true, recheckPolicy: true,
    inputHash: (value: string, identity: Readonly<{ actor: Viewer }>) =>
      hash(`board-operation\0${body(identity.actor)?.job.id ?? 'member'}\0${value}`),
  };
  const agentOnly = { ...common, may: (viewer: Viewer) => !!working(viewer) };

  operations.register(operation({ name: 'bricks.catalogue', write: false, doors: ['http'], input: z.object({}).strict(), output: any,
    may: (viewer) => !!working(viewer) || viewer.kind === 'member',
    // A body is listed every brick; a member, those whose reads may answer them (an owner's bricks to an owner).
    run: (ctx) => ({ bricks: catalogue({ owner: !!working(ctx.viewer) || householdOwner(db, ctx.viewer) }), layouts: layoutCatalogue() }) }));

  operations.register(operation({ name: 'blueprints.list', write: false, doors: ['http'], input: z.object({}).strict(), output: any,
    may: (viewer) => !!working(viewer),
    run(ctx) {
      const { agent, member } = working(ctx.viewer)!;
      return { blueprints: (member ? store.blueprintsOf(agent, member) : []).map((b) => ({ blueprint: b.id, name: b.name, description: b.description,
        parameters: JSON.parse(b.parameters) as unknown, layout: b.layout, uses: b.uses })) };
    } }));

  /** A board's place on the map, for whoever reads it: its parent, its purpose only while the thread's member may read
   * that record now, and its mark for that member. */
  const mapOf = (row: NonNullable<ReturnType<BoardStore['row']>>, viewer: Viewer) => {
    const member = store.memberOf(row.thread), stored = store.purposeOf(row);
    // Both the thread's member and the caller (an agent's body) must be able to read the record now.
    const readable = !!member && !!stored && purposeReadable(db, member, stored) && readableBy(db, viewer, stored);
    const found = store.board(row.id)!;
    return { parent: row.parent, purpose: readable ? stored : null, visitedAt: row.visitedAt,
      mark: member ? boardMark(db, member, { purpose: stored, changedAt: row.changedAt, visitedAt: row.visitedAt, placements: live(found), alsoViewer: viewer }) : null };
  };
  operations.register(operation({ name: 'boards.list', write: false, doors: ['http'], input: z.object({}).strict(), output: any,
    may: (viewer) => !!working(viewer),
    run(ctx) {
      const { thread } = working(ctx.viewer)!;
      return { boards: store.inThread(thread).map((row) => {
        const primary = bigOf(live(store.board(row.id)!));
        return { board: row.id, title: titleSaid(row.title), layout: row.layout, closed: row.closedAt !== null, trailAt: row.trailAt,
          big: primary ? { brick: primary.brick, params: primary.params } : null, ...mapOf(row, ctx.viewer) };
      }) };
    } }));

  operations.register(operation({ ...common, name: 'boards.open',
    input: z.object({ thread: id.optional(), title: title.optional(), blueprint: id.optional(), layout: z.enum(boardLayouts).optional(),
      arguments: params.optional(), place: z.object({ brick: z.string().min(1).max(80), params: params.optional() }).strict().optional(),
      dig: id.optional(), purpose: purpose.optional() }).strict(),
    output: any,
    may: (viewer, input) => !!working(viewer) || (!!input.thread && owns(viewer, input.thread)),
    run(ctx, input) {
      const job = working(ctx.viewer);
      const who: 'agent' | 'member' = job ? 'agent' : 'member';
      const thread = job ? job.thread : input.thread!;
      if (input.title !== undefined && !validTitle(input.title)) throw new Refused(TITLE_RULE);
      sized('arguments', input.arguments); sized('params', input.place?.params);
      if (job && (input.thread || (input.place && input.blueprint))) throw new Refused('A body opens a board in its own thread, with a title and either a blueprint or one brick to place.');
      if (!job && (!input.place || input.title || input.blueprint || input.arguments))
        throw new Refused('A member opens a board by placing one brick.');
      let placed: { brick: string; params: Record<string, unknown> }[] = [];
      // The layout is chosen here, once: no operation changes it later (layouts.ts).
      let layout: BoardLayout = input.layout ?? 'focus';
      if (input.blueprint) {
        // A blueprint carries its own layout; giving one too would be a second answer to the same question.
        if (input.layout) throw new Refused('A blueprint opens its boards in the layout it was saved with. Leave layout out.');
        // Another member's blueprint is answered exactly as one that does not exist.
        const blueprint = job!.member ? store.blueprint(job!.agent, job!.member, input.blueprint) : undefined;
        if (!blueprint) throw new OperationError('denied', 'This agent has no such blueprint.');
        layout = blueprint.layout;
        placed = fill({ parameters: JSON.parse(blueprint.parameters), design: JSON.parse(blueprint.design) } as Design, input.arguments);
      } else if (input.arguments) throw new Refused('Arguments are for a blueprint.');
      else if (input.place) placed = [{ brick: input.place.brick, params: filled(input.place.brick, input.place.params).params }];
      placed.forEach((p, i) => placeable(layout, filled(p.brick, p.params).brick, i));
      // A purpose is a record the thread's member may read now, by its own read rule; anything else is answered as a
      // record that is not there.
      if (input.purpose) {
        const member = store.memberOf(thread);
        // Both must be able to read it: the thread's member, who sees the board, and the caller, who names the record
        // (an agent's body reaches only what the member it works for reaches, by the same rules).
        if (!member || !purposeReadable(db, member, input.purpose as Purpose) || !readableBy(db, ctx.viewer, input.purpose as Purpose))
          throw new OperationError('denied', 'There is no such record to open a board for.');
      }
      // A dig opens above the board it names, which must be open in this thread; whatever that board had dug before
      // closes first, with everything above it (one stack a column).
      let replaced: string[] = [];
      if (input.dig) {
        const under = store.row(input.dig);
        if (!under || under.thread !== thread) throw new OperationError('denied', 'There is no such board in this thread.');
        if (under.closedAt !== null) throw new Refused('That board is closed: reopen it, or dig from an open one.');
        const before = store.openDig(input.dig);
        if (before) replaced = store.closeUp(before.id, who, at(ctx));
      }
      const board = store.open({ thread, title: input.title ?? '', blueprint: input.blueprint, layout, at: at(ctx),
        ...(input.dig ? { parent: input.dig } : {}), ...(input.purpose ? { purpose: input.purpose as Purpose } : {}) });
      if (input.blueprint) store.usedBlueprint(input.blueprint, at(ctx));
      const made = placed.map((p, rank) => ({ id: newPlacementId(), brick: p.brick, params: p.params, rank, placedByKind: who, removed: false } as const));
      const empty = { id: board, title: input.title ?? '', revision: 1, closed: false, layout, placements: [] };
      store.save(empty, { ...empty, placements: [...made] }, [
        { revision: 1, seq: 0, actorKind: who, change: 'open' },
        ...made.map((p, i) => ({ revision: 1, seq: i + 1, actorKind: who, change: 'place' as const, placement: p.id, to: p.rank })),
      ], at(ctx));
      ctx.changed('boards', board);
      for (const one of replaced) ctx.changed('boards', one);
      // A page on a replaced board goes to the new dig; any other page stays where it is (the map, t-2515).
      return { ...result(who, board), ...(input.dig ? { parent: input.dig, replaced } : {}) };
    } }));

  operations.register(operation({ ...common, name: 'boards.change',
    input: z.object({ board: id, changes: z.array(change).min(1).max(CHANGES_PER_CALL_MAX) }).strict(), output: any,
    may: (viewer, input) => mayBoard(viewer, input.board),
    run(ctx, input) {
      const { board, who } = loaded(ctx.viewer, input.board);
      for (const c of input.changes) if (c.change === 'place') sized('params', c.params);
      const next = applyChanges(board, input.changes as Change[], who, newPlacementId);
      store.save(board, next.board, next.rows, at(ctx), next.flagged);
      ctx.changed('boards', board.id);
      return result(who, board.id);
    } }));

  operations.register(operation({ ...common, name: 'boards.read', write: false,
    input: z.object({ board: id, since: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(READ_CHANGES_MIN).max(READ_CHANGES_MAX).optional() }).strict(), output: any,
    may: (viewer, input) => !!working(viewer) && mayBoard(viewer, input.board),
    run(ctx, input) {
      const { board } = loaded(ctx.viewer, input.board);
      // Whole revisions, oldest first, a bounded number of rows: `more` says to read on from the last revision given.
      const { rows, more } = store.changes(board.id, input.since ?? 0, input.limit ?? READ_CHANGES_DEFAULT);
      return { board: board.id, title: titleSaid(board.title), layout: board.layout, revision: board.revision, closed: board.closed,
        placements: live(board).map((p) => ({ placement: p.id, brick: p.brick, params: p.params, rank: p.rank })),
        changes: rows, more };
    } }));

  for (const name of ['close', 'reopen'] as const)
    operations.register(operation({ ...common, name: `boards.${name}`, input: z.object({ board: id }).strict(), output: any,
      may: (viewer, input) => mayBoard(viewer, input.board),
      run(ctx, input) {
        const { board, who } = loaded(ctx.viewer, input.board);
        if (board.closed === (name === 'close')) throw new Refused(name === 'close' ? 'This board is already closed.' : 'This board is already open.');
        const now = at(ctx);
        // Closing closes every board above it too; reopening puts the whole stack back (the map).
        const moved = name === 'close' ? store.closeUp(board.id, who, now) : store.reopenUp(board.id, who, now);
        for (const one of moved) ctx.changed('boards', one);
        return { ...result(who, board.id), [name === 'close' ? 'closedBoards' : 'reopened']: moved,
          ...(name === 'close' ? { landing: store.landing(board.id) } : {}) };
      } }));

  operations.register(operation({ ...common, name: 'boards.act',
    input: z.object({ board: id, placement: id, action: z.string().min(1).max(80), detail: params }).strict(), output: any,
    may: (viewer, input) => { const row = store.row(input.board); return !!row && owns(viewer, row.thread); },
    run(ctx, input) {
      const { board } = loaded(ctx.viewer, input.board);
      sized('detail', input.detail);
      const revision = store.stamp(board, actRow(board, input.placement, input.action, input.detail), at(ctx));
      ctx.changed('boards', board.id);
      return { board: board.id, revision };
    } }));

  operations.register(operation({ ...common, name: 'boards.seen',
    input: z.object({ board: id, placement: id }).strict(), output: any,
    may: (viewer, input) => { const row = store.row(input.board); return !!row && owns(viewer, row.thread); },
    run(ctx, input) {
      const cleared = store.seen(input.board, input.placement);
      if (cleared) ctx.changed('boards', input.board);
      return { board: input.board, cleared };
    } }));

  // The member had a board on screen (it came on screen, or left it): what "moved since you were there" compares.
  // Quiet, as boards.seen is: no change row, no revision, nothing the agent is told.
  operations.register(operation({ ...common, name: 'boards.visit',
    input: z.object({ board: id }).strict(), output: any,
    may: (viewer, input) => { const row = store.row(input.board); return !!row && owns(viewer, row.thread); },
    run(ctx, input) {
      const visited = store.visit(input.board, at(ctx));
      if (visited) ctx.changed('boards', input.board);
      return { board: input.board, visitedAt: at(ctx) };
    } }));

  operations.register(operation({ ...agentOnly, name: 'boards.brief', input: z.object({}).strict(), output: any,
    run(ctx) {
      const { thread } = working(ctx.viewer)!;
      const text = store.takeBrief(thread);
      ctx.changed('boards', thread);
      return { text };
    } }));

  operations.register(operation({ ...agentOnly, name: 'blueprints.save',
    input: z.object({ board: id, name: z.string().trim().min(1).max(BLUEPRINT_NAME_MAX), description: z.string().trim().max(BLUEPRINT_DESCRIPTION_MAX),
      placements: z.array(z.object({ placement: id, open: z.record(z.string().max(PARAMS_KEY_MAX), z.string().max(PARAMS_KEY_MAX)).optional() }).strict()).min(1).max(PLACEMENTS_MAX) }).strict(),
    output: any,
    may: (viewer, input) => !!working(viewer) && mayBoard(viewer, input.board),
    run(ctx, input) {
      const owner = blueprintsFor(ctx.viewer);
      // Both are repeated to this member's later jobs by blueprints.list: one clean line each (core/line-name.ts).
      if (!isCleanLine(input.name) || !isCleanLine(input.description)) throw new Refused(`A blueprint's name and its description are each ${CLEAN_LINE}.`);
      const { board } = loaded(ctx.viewer, input.board);
      const design = designFrom(board, input.placements);
      const blueprint = store.saveBlueprint({ ...owner, name: input.name, description: input.description,
        parameters: JSON.stringify(design.parameters), design: JSON.stringify(design.design), layout: board.layout ?? 'focus', at: at(ctx), newId: () => 'bp-' + randomUUID() });
      ctx.changed('blueprints', blueprint);
      return { blueprint, name: input.name, parameters: design.parameters };
    } }));

  return store;
}
