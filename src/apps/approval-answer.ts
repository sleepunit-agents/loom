import {shellCommandRecord} from './shell-command-record.js';
import {and,desc,eq,inArray,exists,notExists} from 'drizzle-orm';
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
/** What an automatic merge allowance by the review loop records as its basis (shared-work-body.ts, approvals.request). */
export const LOOP_ALLOWANCE='Review loop permits this exact head on the owner’s word';
/** Whether an allow event is loom's own, not an owner's answer: the review loop's allowance, or a standing rule's.
 * Neither lifts an owner's denial; only an owner's explicit answer does. */
export function automaticAllowance(event:{event:string;note:string}):boolean{
 return event.event==='allow'&&(event.note===LOOP_ALLOWANCE||event.note.startsWith('Standing '));
}
/** A later explicit No dominates a standing answer until a later owner Allow supersedes it. */
export function lastApprovalAnswer(db:DataDatabase,agent:string,kind:Approval['kind'],target:string){
 return db.select({event:approvalRecord.event,approval:approvalRecord.approval}).from(approvalRecord)
  .innerJoin(approvals,eq(approvals.id,approvalRecord.approval))
  .where(and(eq(approvals.agent,agent),eq(approvals.kind,kind),eq(approvals.target,target),kind==='command'?sameCommandForm(db,false):undefined,inArray(approvalRecord.event,['allow','deny'])))
  .orderBy(desc(approvalRecord.seq)).limit(1).get();
}
