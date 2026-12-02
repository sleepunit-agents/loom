/** The map's record side (docs/specs/boards.md, "The map"): a board's purpose (the record whose end ends it), whether
 * a member may read it now, when it ended, and the one mark a board carries on the map. Every read is through the
 * same visibility rules the record's own brick reads it with (policy.ts), for the member the board is shown to. */
import { and, eq, getTableColumns, inArray, isNotNull, max, notInArray } from 'drizzle-orm';
import type { Viewer } from '../../policy.js';
import type { DataDatabase } from '../data/database.js';
import { approvalRecord, approvals, changeReviewRounds, changes, conversations, inbox, jobs } from '../data/schema.js';
import { conversationVisibility, talkVisibility } from '../data/conversation-visibility.js';
import { workVisibility } from '../data/work-visibility.js';
import { workAnswersAllowed } from '../../shared-work-access.js';

export const purposeKinds = ['review', 'session', 'question', 'approval'] as const;
export type PurposeKind = (typeof purposeKinds)[number];
export interface Purpose { kind: PurposeKind; ref: string }
/** The marks, strongest first: the map shows a board's strongest one. */
export type Mark = 'needs-you' | 'moved' | 'working' | 'done';

const JOB_ENDED = ['done', 'failed', 'stopped', 'lost'] as const;

/** Whether `member` may read the record a purpose names, now, by the record's own read rule. */
export function purposeReadable(db: DataDatabase, member: string, purpose: Purpose): boolean {
  return readableBy(db, { kind: 'member', id: member }, purpose);
}
/** Whether this viewer (a member, or an agent's body working for one) may read the record, by its own read rule. */
export function readableBy(db: DataDatabase, viewer: Viewer, purpose: Purpose): boolean {
  switch (purpose.kind) {
    case 'review': return !!db.select({ id: changes.id }).from(changes)
      .where(and(eq(changes.id, purpose.ref), workVisibility(viewer).changes!(getTableColumns(changes)))).get();
    case 'approval': return !!db.select({ id: approvals.id }).from(approvals)
      .where(and(eq(approvals.id, purpose.ref), workVisibility(viewer).approvals!(getTableColumns(approvals)))).get();
    case 'session': return !!db.select({ id: conversations.id }).from(conversations)
      .where(and(eq(conversations.id, purpose.ref), conversationVisibility(viewer).conversations!(getTableColumns(conversations)))).get();
    case 'question': return !!db.select({ id: inbox.id }).from(inbox)
      .where(and(eq(inbox.id, purpose.ref), talkVisibility(viewer).inbox!(getTableColumns(inbox)))).get();
  }
}

/** When a purpose's record ended, or null while it has not: a pull request merged or closed, an approval decided,
 * a question answered, a session whose every job has ended. A record that is not there has not ended. */
export function purposeEnd(db: DataDatabase, purpose: Purpose): string | null {
  switch (purpose.kind) {
    case 'review': {
      const row = db.select({ state: changes.state, closedAt: changes.closedAt, updatedAt: changes.updatedAt }).from(changes).where(eq(changes.id, purpose.ref)).get();
      return row && row.state !== 'open' ? row.closedAt ?? row.updatedAt : null;
    }
    case 'approval': {
      const row = db.select({ state: approvals.state, decidedAt: approvals.decidedAt, usedAt: approvals.usedAt, expiresAt: approvals.expiresAt, askedAt: approvals.askedAt })
        .from(approvals).where(eq(approvals.id, purpose.ref)).get();
      if (!row || row.state === 'pending') return null;
      // An answered card ended when it was answered: using the allowance or letting it expire later is not a second
      // end, or a board the member reopened after the answer would close again (with every dig above it).
      if (row.decidedAt) return row.decidedAt;
      // A withdrawal (a stale merge card among them) leaves no decision: its time is its own event's.
      if (row.state === 'withdrawn') return lastEvent(db, purpose.ref, 'withdraw') ?? row.askedAt;
      if (row.state === 'expired') return row.expiresAt ?? lastEvent(db, purpose.ref) ?? row.askedAt;
      return (row.state === 'used' ? row.usedAt : null) ?? lastEvent(db, purpose.ref) ?? row.askedAt;
    }
    case 'question': {
      const row = db.select({ state: inbox.state, answeredAt: inbox.answeredAt, doneAt: inbox.doneAt, changedAt: inbox.changedAt }).from(inbox).where(eq(inbox.id, purpose.ref)).get();
      return row && (row.state === 'answered' || row.state === 'resolved' || row.state === 'done') ? row.answeredAt ?? row.doneAt ?? row.changedAt : null;
    }
    case 'session': {
      const running = db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.conversation, purpose.ref), notInArray(jobs.state, [...JOB_ENDED]))).limit(1).get();
      if (running) return null;
      return db.select({ at: max(jobs.endedAt) }).from(jobs).where(eq(jobs.conversation, purpose.ref)).get()?.at ?? null;
    }
  }
}

/** When a purpose's record last changed, cheaply, through each record's own row or index: a pull request's update
 * (a new head, a review round filed, a merge), an approval asked or decided, a question's inbox row, a session's last
 * turn or the end of its latest job. Null for a record that is not there. */
export function purposeChangedAt(db: DataDatabase, purpose: Purpose): string | null {
  switch (purpose.kind) {
    case 'review': {
      // A review round filed (its completedAt) changes the review without touching the pull request's own row.
      const updated = db.select({ at: changes.updatedAt }).from(changes).where(eq(changes.id, purpose.ref)).get()?.at ?? null;
      const round = db.select({ at: max(changeReviewRounds.completedAt) }).from(changeReviewRounds).where(eq(changeReviewRounds.change, purpose.ref)).get()?.at ?? null;
      return updated === null ? null : [updated, round].filter((x): x is string => !!x).sort().at(-1)!;
    }
    case 'approval': {
      const row = db.select({ asked: approvals.askedAt, decided: approvals.decidedAt, used: approvals.usedAt }).from(approvals).where(eq(approvals.id, purpose.ref)).get();
      return row ? [row.asked, row.decided, row.used, lastEvent(db, purpose.ref)].filter((x): x is string => !!x).sort().at(-1)! : null;
    }
    case 'question': return db.select({ at: inbox.changedAt }).from(inbox).where(eq(inbox.id, purpose.ref)).get()?.at ?? null;
    case 'session': {
      const last = db.select({ at: conversations.lastAt }).from(conversations).where(eq(conversations.id, purpose.ref)).get()?.at ?? null;
      const ended = db.select({ at: max(jobs.endedAt) }).from(jobs).where(eq(jobs.conversation, purpose.ref)).get()?.at ?? null;
      return [last, ended].filter((x): x is string => !!x).sort().at(-1) ?? null;
    }
  }
}

/** The time of a card's latest event (of one kind, where given), through its own index. */
function lastEvent(db: DataDatabase, approval: string, event?: 'withdraw'): string | null {
  return db.select({ at: max(approvalRecord.at) }).from(approvalRecord)
    .where(event ? and(eq(approvalRecord.approval, approval), eq(approvalRecord.event, event)) : eq(approvalRecord.approval, approval)).get()?.at ?? null;
}

/** Whether a session (a conversation) is at work now: a job queued or running in it. */
function sessionWorking(db: DataDatabase, conversation: string): boolean {
  return !!db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.conversation, conversation), notInArray(jobs.state, [...JOB_ENDED]))).limit(1).get();
}
/** Whether a session waits on the member, as loom already records it: an inbox item from it to them not yet
 * answered (a question or a request for a word), or an approval it raised still pending. */
function sessionWaits(db: DataDatabase, member: string, conversation: string): boolean {
  const viewer: Viewer = { kind: 'member', id: member };
  const asked = db.select({ id: inbox.id }).from(inbox).where(and(eq(inbox.conversation, conversation), eq(inbox.toKind, 'person'), eq(inbox.to, member),
    inArray(inbox.state, ['waiting', 'taken']), isNotNull(inbox.answers), talkVisibility(viewer).inbox!(getTableColumns(inbox)))).limit(1).get();
  if (asked) return true;
  // Only a household owner answers a card: a pending card waits on nobody else.
  if (!workAnswersAllowed(db, viewer)) return false;
  return !!db.select({ id: approvals.id }).from(approvals).where(and(eq(approvals.conversation, conversation), eq(approvals.state, 'pending'),
    workVisibility(viewer).approvals!(getTableColumns(approvals)))).limit(1).get();
}
/** Whether the approvals queue (its default, pending view) has a request waiting that this member may answer: one
 * pending that they (and the agent reading, where one is) may read, for a household owner, who alone answers cards. */
function queueWaits(db: DataDatabase, member: string, also?: Viewer): boolean {
  if (!workAnswersAllowed(db, { kind: 'member', id: member })) return false;
  const viewers: Viewer[] = [{ kind: 'member', id: member }, ...(also ? [also] : [])];
  return !!db.select({ id: approvals.id }).from(approvals).where(and(eq(approvals.state, 'pending'),
    ...viewers.map((v) => workVisibility(v).approvals!(getTableColumns(approvals))))).limit(1).get();
}

/** Whether a record waits on the member: an approval pending, a question to them not yet answered. Read only where
 * the member may read the record. */
function waitsOnMember(db: DataDatabase, member: string, kind: 'approval' | 'question', ref: string): boolean {
  if (!purposeReadable(db, member, { kind, ref })) return false;
  if (kind === 'approval') return workAnswersAllowed(db, { kind: 'member', id: member }) && db.select({ state: approvals.state }).from(approvals).where(eq(approvals.id, ref)).get()?.state === 'pending';
  // An item with no answers is FYI: there is nothing for the member to answer.
  const row = db.select({ state: inbox.state, toKind: inbox.toKind, to: inbox.to, answers: inbox.answers }).from(inbox).where(eq(inbox.id, ref)).get();
  return !!row && row.toKind === 'person' && row.to === member && row.answers !== null && (row.state === 'waiting' || row.state === 'taken');
}

export interface MarkInput {
  /** Who else must be able to read a record for it to count: the agent's body reading boards.list. The member's own
   * reach is always required. */
  alsoViewer?: Viewer;
  purpose: Purpose | null;
  changedAt: string;
  visitedAt: string | null;
  /** The board's live placements: their brick, params and whether the agent flagged them unseen. */
  placements: readonly { brick: string; params: Record<string, unknown>; flagged?: boolean }[];
}
/** The one mark a board carries on the map for this member, or none. Strongest first: needs you (a flag the agent set
 * and the member has not looked at, or an approval, question or session on the board or as its purpose waiting on
 * them), moved since they were there (a change to the board, or to its purpose's record, after their last visit),
 * working (a session on the board or as its purpose at work), done (its purpose over). A record the member (and the
 * agent reading, where one is) may not read gives no mark. */
export function boardMark(db: DataDatabase, member: string, board: MarkInput): Mark | null {
  const reads = (purpose: Purpose) => purposeReadable(db, member, purpose) && (!board.alsoViewer || readableBy(db, board.alsoViewer, purpose));
  const purpose = board.purpose && reads(board.purpose) ? board.purpose : null;
  const ref = (v: unknown) => (typeof v === 'string' ? v : null);
  const shown = (kind: Purpose['kind'], v: unknown): Purpose | null => { const r = ref(v); return r && reads({ kind, ref: r }) ? { kind, ref: r } : null; };
  const records = [
    ...(purpose ? [purpose] : []),
    ...board.placements.flatMap((p) => {
      const one = p.brick === 'approval' ? shown('approval', p.params.approval) : p.brick === 'question' ? shown('question', p.params.item)
        : p.brick === 'session' ? shown('session', p.params.session) : null;
      return one ? [one] : [];
    }),
  ];
  const waits = (r: Purpose) => r.kind === 'session' ? sessionWaits(db, member, r.ref)
    : r.kind === 'approval' || r.kind === 'question' ? waitsOnMember(db, member, r.kind, r.ref) : false;
  const queue = board.placements.some((p) => p.brick === 'approvals' && (p.params.state ?? 'pending') === 'pending');
  if (board.placements.some((p) => p.flagged) || records.some(waits) || (queue && queueWaits(db, member, board.alsoViewer))) return 'needs-you';
  const purposeMoved = purpose && board.visitedAt ? (purposeChangedAt(db, purpose) ?? '') > board.visitedAt : false;
  if (board.visitedAt && (board.changedAt > board.visitedAt || purposeMoved)) return 'moved';
  if (records.some((r) => r.kind === 'session' && sessionWorking(db, r.ref))) return 'working';
  if (purpose && purposeEnd(db, purpose)) return 'done';
  return null;
}
