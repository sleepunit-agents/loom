import {parseMergeTarget} from './merge-target.js';
import {shellCommandRecord} from './shell-command-record.js';
import {and,desc,eq,inArray,exists,like,ne,notExists,or} from 'drizzle-orm';
import type {DataDatabase} from '../core/data/database.js';
import {approvals,approvalRecord} from '../core/data/schema.js';
import type {Approval} from './approvals.js';
/** The request event is written by the service. A named target can contain any text,
 * including the digest used by a different shell card. */
export function shellRequestRecord(db: DataDatabase, id: string | typeof approvals.id) {
 return db.select({seq:approvalRecord.seq}).from(approvalRecord)
   .where(and(eq(approvalRecord.approval,id),eq(approvalRecord.event,'request'),eq(approvalRecord.note,shellCommandRecord)));
}
export function sameCommandForm(db: DataDatabase, literal: boolean) {
 const request = shellRequestRecord(db,approvals.id);
 return literal ? exists(request) : notExists(request);
}
/** The note the approval service alone writes on the request event of the review loop's stop card (approvals.ts,
 * `request`). A card is the loop's stop card by this, never by its `why` or `details`, which a body's request may copy. */
export const loopStopRecord='Review loop stop card';
/** Whether card `id` (a column or a value) is the loop's own stop card: its request event carries `loopStopRecord`. */
export function loopStopCard(db:DataDatabase,id:string|typeof approvals.id){
 return exists(db.select({seq:approvalRecord.seq}).from(approvalRecord)
  .where(and(eq(approvalRecord.approval,id),eq(approvalRecord.event,'request'),eq(approvalRecord.note,loopStopRecord))));
}
// A withdrawal with a reason records the source read that retired this head. A requester's
// earlier manual withdrawal has no reason, so the stop still holds until that first source read.
export function movedLoopCard(db:DataDatabase) {
 return exists(db.select({seq:approvalRecord.seq}).from(approvalRecord)
  .where(and(eq(approvalRecord.approval,approvals.id),eq(approvalRecord.event,'withdraw'),ne(approvalRecord.note,''))));
}
export function loopCardWithEvidence(db:DataDatabase) {
 return exists(db.select({seq:approvalRecord.seq}).from(approvalRecord)
  .where(and(eq(approvalRecord.approval,approvals.id),eq(approvalRecord.event,'request'),
    or(eq(approvalRecord.note,loopStopRecord),like(approvalRecord.note,'Review loop evidence through step %')))));
}
/** What an automatic merge allowance by the review loop records as its basis (shared-work-body.ts, approvals.request). */
export { LOOP_ALLOWANCE } from './loop-allowance.js';
/** Whether an allowed card is loom's own, not an owner's answer: the review loop's allowance, or a standing rule's.
 * Neither lifts an owner's denial; only an owner's explicit answer does. */
export function automaticAllowance(card:{decidedBy:string|null}):boolean{
 return card.decidedBy===null;
}
/** A later explicit No dominates a standing answer until a later owner Allow supersedes it. */
export function lastApprovalAnswer(db:DataDatabase,agent:string,kind:Approval['kind'],target:string){
 const change=kind==='merge'?parseMergeTarget(target)?.change:undefined;
 const ownerAnswer=change?lastChangeAnswer(db,change):undefined;
 if(ownerAnswer?.event==='deny')return ownerAnswer;
 const exact=db.select({event:approvalRecord.event,approval:approvalRecord.approval}).from(approvalRecord)
  .innerJoin(approvals,eq(approvals.id,approvalRecord.approval))
  .where(and(eq(approvals.agent,agent),eq(approvals.kind,kind),eq(approvals.target,target),kind==='command'?sameCommandForm(db,false):undefined,inArray(approvalRecord.event,['allow','deny'])))
  .orderBy(desc(approvalRecord.seq)).limit(1).get();
 // A later owner allow also lifts a denial on a revisited earlier head; it grants no exact-head allowance itself.
 return exact?.event==='deny'&&ownerAnswer?.event==='allow'?undefined:exact;
}

/** The latest explicit answer for the whole change, across heads and across agents. Automatic cards have no person as
 * decider; a denial is always retained, including revocation of an automatic card. Notes are display text, not authority.
 * Not filtered by the asking agent: a pull request in a repository loom does not read has no change row to bind it to one
 * agent, so any agent can name it, and an owner's No on it binds every one of them. */
export function lastChangeAnswer(db:DataDatabase,change:string){
 return db.select({target:approvals.target,event:approvalRecord.event,approval:approvalRecord.approval,decidedBy:approvals.decidedBy}).from(approvalRecord)
  .innerJoin(approvals,eq(approvals.id,approvalRecord.approval))
  // The LIKE narrows the scan; `_` and `%` in a change id are wildcards there, so the exact test is parseMergeTarget's.
  .where(and(eq(approvals.kind,'merge'),like(approvals.target,change+'@%'),inArray(approvalRecord.event,['allow','deny'])))
  .orderBy(desc(approvalRecord.seq)).all().find(row=>parseMergeTarget(row.target)?.change===change&&(row.event==='deny'||!automaticAllowance(row)));
}
