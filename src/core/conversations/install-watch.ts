import { createHash } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { type DataDatabase } from '../data/database.js';
import { changes, conversations, threads, triggerLog, triggers } from '../data/schema.js';
import { firedOutside, logTrigger, recordWatch } from '../tempo/triggers.js';
import { OperationError } from '../operations/index.js';
import { Conversations } from './index.js';
import { cappedWords, chainColumns, drawWake, logWoke, onward, recordTriggerChain, triggerChain, wakeHeld, type Chain } from './wakes.js';
import { householdOwner } from '../../shared-sharing.js';

const repository = 'sleepunit-agents/loom';
const requested = 'install-requested';
export type InstallRequest = { id: string; number: number; head: string; conversation: string; agent: string; member: string; project: string | null };

/** The request and its one-shot wake commit with the operation receipt. Only this
 * operation records install-requested. An ordinary user-editable watch never runs code. */
export function requestInstall(db: DataDatabase, at: string, cv: typeof conversations.$inferSelect, chain: Chain, number: number, head: string) {
  const change = db.select().from(changes).where(eq(changes.id, `github:${repository}#${number}`)).get();
  if (!change || change.baseBranch !== 'next' || change.headCommit !== head || change.state === 'closed' ||
      change.agent !== cv.agent || change.project !== cv.project || !cv.member || !householdOwner(db, {kind:'member',id:cv.member}))
    throw new OperationError('denied', 'Installation requires a household owner and the current head of this project’s Loom pull request into next');
  const path = onward(chain, cv.id);
  const conversation = path.chain[0];
  const thread = db.select().from(threads).where(and(eq(threads.conversation, conversation), isNull(threads.archivedAt))).get();
  const origin = db.select().from(conversations).where(eq(conversations.id, conversation)).get();
  if (!thread || origin?.venue !== 'loom' || origin.member !== cv.member || origin.agent !== cv.agent) throw new OperationError('denied','An active asking conversation is required');
  const id = 'install-' + createHash('sha256').update(JSON.stringify([number,head,conversation])).digest('hex');
  const request: InstallRequest = {id, number, head, conversation, agent:cv.agent, member:cv.member, project:cv.project};
  if (!db.select().from(triggerLog).where(and(eq(triggerLog.trigger,id),eq(triggerLog.event,requested))).get()) {
    recordWatch(db,at,{id,ownerKind:'agent',owner:cv.agent,sourceKind:'job',watches:id,lifespan:'once',targetKind:'inbox',toKind:'agent',to:cv.agent,
      project:cv.project,note:`Install Loom after #${number} merges into next`,conversation,askedByKind:'member',askedBy:cv.member});
    recordTriggerChain(db,at,id,path);
    logTrigger(db,at,id,requested,JSON.stringify(request));
  }
  return {watch:id};
}

export function waitingInstalls(db: DataDatabase): InstallRequest[] {
  return db.select({note:triggerLog.note}).from(triggerLog).innerJoin(triggers,eq(triggers.id,triggerLog.trigger))
    .where(and(eq(triggerLog.event,requested),eq(triggers.enabled,true),eq(triggers.state,'standing'))).orderBy(asc(triggerLog.seq)).all()
    .map(row=>JSON.parse(row.note) as InstallRequest);
}

export function installOwnerPresent(db: DataDatabase, r: InstallRequest) {
  return householdOwner(db,{kind:'member',id:r.member}) && !!db.select({id:threads.id}).from(threads)
    .innerJoin(conversations,eq(threads.conversation,conversations.id)).where(and(eq(conversations.id,r.conversation),
      eq(conversations.agent,r.agent),eq(conversations.member,r.member),isNull(threads.archivedAt))).get();
}

export function reportInstall(db: DataDatabase, r: InstallRequest, status: string, words: string) {
  db.transaction(()=>{
    const watch = db.select().from(triggers).where(eq(triggers.id,r.id)).get();
    if (!watch?.enabled || watch.state !== 'standing') return;
    const at = new Date().toISOString(), chain = triggerChain(db,r.id);
    const held = wakeHeld(db,r.conversation,at,chain), mail = new Conversations(db,()=>at);
    firedOutside(db,at,r.id,status);
    if (!installOwnerPresent(db,r)) return;
    const change = `github:${repository}#${r.number}`;
    const item = held ? undefined : mail.send({conversation:r.conversation,toKind:'agent',to:r.agent,member:r.member,agent:r.agent,
      project:r.project,fromKind:'schedule',fromId:r.id,source:'trigger',sourceId:r.id,words,...chainColumns(chain!,r.member),refs:[change]});
    if (item) logWoke(db,at,r.id,item.id);
    if (held === 'capped') mail.send({toKind:'person',to:r.member,source:'notice',sourceId:r.id,fromKind:'unknown',words:cappedWords(r.conversation,'the install result')+' '+words});
    drawWake(db,at,r.conversation,{event:'install',number:r.number,change,outcome:status,trigger:r.id,
      ...(item?{word:r.member,chainAt:chain!.startedAt,links:chain!.chain.length}:{held})},item?.id??null,false);
  });
}
