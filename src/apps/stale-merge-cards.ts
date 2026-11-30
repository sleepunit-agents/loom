import { and, eq, ne, not, or, sql } from 'drizzle-orm';
import type { DataDatabase } from '../core/data/database.js';
import { approvals, changes } from '../core/data/schema.js';
import { loopCardWithEvidence, movedLoopCard } from './approval-answer.js';
import { approvalService } from './approvals.js';

export function movedPull(number: number, state: string) {
  const update = state === 'closed' ? 'closed' : state === 'merged' ? 'merged' : 'moved on';
  return `#${number} ${update}. Nothing for you here.`;
}

export function staleMergeCards(db: DataDatabase, change?: string) {
  return db.select({id: approvals.id, agent: approvals.agent, number: changes.number, state: changes.state}).from(approvals)
    .innerJoin(changes, sql`${changes.id} = substr(${approvals.target}, 1, instr(${approvals.target}, '@') - 1)`)
    .where(and(eq(approvals.kind, 'merge'), or(eq(approvals.state, 'pending'),
      and(eq(approvals.state, 'withdrawn'), loopCardWithEvidence(db), not(movedLoopCard(db)))), change ? eq(changes.id, change) : undefined,
      or(ne(changes.state, 'open'), ne(approvals.target, sql`${changes.id} || '@' || ${changes.headCommit}`)))).all();
}

export function withdrawStaleMergeCards(db: DataDatabase, now: () => string, change?: string) {
  const service = approvalService(db, undefined, now);
  for (const card of staleMergeCards(db, change)) service.withdraw(card.id, card.agent, movedPull(card.number, card.state));
}
