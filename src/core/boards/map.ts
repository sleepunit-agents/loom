/** The map's record side (docs/specs/boards.md, "The map"): a board's purpose (the record whose end ends it), whether
 * a member may read it now, when it ended, and the one mark a board carries on the map. Every read is through the
 * same visibility rules the record's own brick reads it with (policy.ts), for the member the board is shown to. */
import { and, eq, getTableColumns, max, notInArray } from 'drizzle-orm';
import type { Viewer } from '../../policy.js';
import type { DataDatabase } from '../data/database.js';
import { approvals, changes, conversations, inbox, jobs } from '../data/schema.js';
import { conversationVisibility, talkVisibility } from '../data/conversation-visibility.js';
import { workVisibility } from '../data/work-visibility.js';

export const purposeKinds = ['review', 'session', 'question', 'approval'] as const;
export type PurposeKind = (typeof purposeKinds)[number];
export interface Purpose { kind: PurposeKind; ref: string }
/** The marks, strongest first: the map shows a board's strongest one. */
export type Mark = 'needs-you' | 'moved' | 'working' | 'done';

const JOB_ENDED = ['done', 'failed', 'stopped', 'lost'] as const;

/** Whether `member` may read the record a purpose names, now, by the record's own read rule. */
export function purposeReadable(db: DataDatabase, member: string, purpose: Purpose): boolean {
  const viewer: Viewer = { kind: 'member', id: member };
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
      const row = db.select({ state: approvals.state, decidedAt: approvals.decidedAt, askedAt: approvals.askedAt }).from(approvals).where(eq(approvals.id, purpose.ref)).get();
      return row && row.state !== 'pending' ? row.decidedAt ?? row.askedAt : null;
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

/** Whether a purpose's record is at work now: a session with a job queued or running. */
function purposeWorking(db: DataDatabase, purpose: Purpose): boolean {
  return purpose.kind === 'session' &&
    !!db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.conversation, purpose.ref), notInArray(jobs.state, [...JOB_ENDED]))).limit(1).get();
}

/** Whether a record waits on the member: an approval pending, a question to them not yet answered. Read only where
 * the member may read the record. */
function waitsOnMember(db: DataDatabase, member: string, kind: 'approval' | 'question', ref: string): boolean {
  if (!purposeReadable(db, member, { kind, ref })) return false;
  if (kind === 'approval') return db.select({ state: approvals.state }).from(approvals).where(eq(approvals.id, ref)).get()?.state === 'pending';
  const row = db.select({ state: inbox.state, toKind: inbox.toKind, to: inbox.to }).from(inbox).where(eq(inbox.id, ref)).get();
  return !!row && row.toKind === 'person' && row.to === member && (row.state === 'waiting' || row.state === 'taken');
}

export interface MarkInput {
  purpose: Purpose | null;
  changedAt: string;
  visitedAt: string | null;
  /** The board's live placements: their brick, params and whether the agent flagged them unseen. */
  placements: readonly { brick: string; params: Record<string, unknown>; flagged?: boolean }[];
}
/** The one mark a board carries on the map for this member, or none. Strongest first: needs you (a flag the agent set
 * and the member has not looked at, an approval or a question on the board, or its purpose, waiting on them), moved
 * since they were there (a change after their last visit), working (its purpose session at work), done (its purpose
 * over). A purpose the member may not read gives no mark. */
export function boardMark(db: DataDatabase, member: string, board: MarkInput): Mark | null {
  const purpose = board.purpose && purposeReadable(db, member, board.purpose) ? board.purpose : null;
  const asks = (kind: 'approval' | 'question', ref: unknown) => typeof ref === 'string' && waitsOnMember(db, member, kind, ref);
  const needs = board.placements.some((p) => p.flagged ||
    (p.brick === 'approval' && asks('approval', p.params.approval)) || (p.brick === 'question' && asks('question', p.params.item))) ||
    (!!purpose && (purpose.kind === 'approval' || purpose.kind === 'question') && asks(purpose.kind, purpose.ref));
  if (needs) return 'needs-you';
  if (board.visitedAt && board.changedAt > board.visitedAt) return 'moved';
  if (purpose && purposeWorking(db, purpose)) return 'working';
  if (purpose && purposeEnd(db, purpose)) return 'done';
  return null;
}
